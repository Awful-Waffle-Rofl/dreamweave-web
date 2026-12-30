/**
 * DreamWeave front door, step 5: the hand-off between the DOM front door and the game engine (main.ts).
 *
 * One instance per page (`frontDoorHandoff`). bootEntry.ts attaches the mounted door and passes `onPlay` to it; main.ts
 * asks it, at a few hook points, whether the door is in charge of this page's login. The decisions main.ts makes from
 * those answers are the pure functions at the bottom of this file (`hook*`), so they are tested here and main.ts only
 * acts on them.
 *
 *  - `takeLogin()` stands in for the launcher (main.ts runLauncher). Coming back from the engine (logout, Exit Game, a
 *    failed enter) it shows the door again on the select screen for the same account, then resolves with the
 *    credentials and the character the player pressed Play on. main.ts logs in with them, as a launcher login.
 *  - `characterList()` is asked on every CharacterList: enter the chosen character (`enter`), it is gone (`missing`),
 *    go back to the door (`door`), drop it (`ignore`), or null: not ours (the door is off, or the engine's own resume
 *    of a drop in the world, for a character still on the list).
 *  - `worldEntered()`: the world is up; the door (on "Entering Dereth..." until now) is hidden and its views disposed, once the
 *    portal tunnel behind it has a picture (doorLinks.ts `holdDoor`).
 *  - `leaving(refusal)`: main.ts is leaving for the launcher; the refusal, if any, becomes the door's banner.
 *  - `holdsScreen()`: the door is up and the engine has no session (late events of the session just closed are dropped).
 *
 * The engine does not log in again on Play. The door's one connection (a DoorConnection, doorConnection.ts) is attached
 * (`attachSession`), main.ts takes it (`hookAdoptConnection`) as its own connection, and its connect() adopts the door's live
 * session: no release wait applies to a live session (`deliver`), and a leave that ends the session (`hookLeaveSession`) hands it
 * back to the door ended (`hookLeaveEnd`). A logoff leave keeps the session instead (it is back at character select), and the door
 * lists the account from ACE's post-logoff CharacterList with no re-list and no wait. Anything that is not an adoption (a session that ended, a different account) is the
 * fresh login of before, after the waits below.
 *
 * ACE keeps a session for 2 s after its connection ends (Session.Terminate sets TerminationEndTicks to now + 2 s, and
 * NetworkManager.Find still returns it), so a login inside that window is answered "account still logged on". Every
 * ACE session is therefore spaced by `ACE_RELEASE_MS`: the door's idle() waits that long after its own last headless
 * session, the hand-off waits that long after the engine left, and the re-list after a return starts no sooner.
 *
 * Nothing here runs unless a door was attached: with the front door off (or failed to mount) every call is inert and
 * main.ts behaves exactly as before. This module imports no DOM, engine or copy module, so main.ts loads it statically
 * at no cost to the flag-off bundle.
 */
import { doorLinks, type DoorLinks } from './doorLinks.js';
import type { CharacterSlot, Session } from './state.js';
import type { DoorConnection } from './doorConnection.js';
import type { WorldSession } from '../worldSession.js';
import { isNeverPlayed } from '../select/summaries.js';

/**
 * The hand-off's player-facing text (re-exported by copy.ts, the index of every front door string). It lives here so
 * main.ts does not pull copy.ts into the main bundle.
 */
export const HANDOFF_COPY = {
  // TODO(owner copy): the chosen character is not on the account's list any more (deleted elsewhere, say).
  characterMissing: 'That character is no longer on this account.',
  // TODO(owner copy): Play was pressed but the world never came up.
  enterTimedOut: 'Entering the world took too long. Please try again.',
} as const;

/** The part of the front door (frontDoor.ts) the hand-off drives. */
export interface HandoffDoor {
  /** Hide the door and dispose its views (the engine owns the screen). */
  suspend(): void;
  /** Show the door again on the select screen of the signed-in account (Start when signed out). */
  resume(o: { notice: string | null; engineEnded?: boolean; cause?: NoticeCause }): void;
  /** List the signed-in account again (with summaries). */
  refresh(): Promise<void>;
  /** Resolves when no door session operation is running and the last one is `ACE_RELEASE_MS` behind. */
  idle(): Promise<void>;
  dispose(): void;
  /** The door's one connection (null before its first sign-in); attach() hands it to attachSession. Absent: no session to adopt. */
  connection?(): DoorConnection | null;
}

export interface HandoffLogin { username: string; password: string; guid: number; name: string }

/**
 * True when the character the player pressed Play on has never logged out of the world: its summary says
 * `last_played_unix === null` (isNeverPlayed). No summary (the list had none, or it does not carry this guid) is NOT first play, so an
 * existing character never gets the new-character defaults by accident.
 */
export function isFirstPlay(session: Readonly<Pick<Session, 'summaries'>>, guid: number): boolean {
  return isNeverPlayed(session.summaries?.characters.find((c) => c.guid === guid));
}

/** The engine's CharacterList slot, as main.ts builds it (id is the guid in decimal). */
export interface EngineSlot { id: string; name: string; deleteTime?: number }

export type ListDecision =
  | { kind: 'enter'; slot: EngineSlot }
  | { kind: 'missing'; message: string }
  | { kind: 'door' }
  | { kind: 'ignore' }
  | null;

export type HandoffPhase = 'door' | 'pending' | 'connecting' | 'entering' | 'world';

/** What main.ts leaveForLauncher does: its old path, the door takes over, or nothing (the door is already up). */
export type LeaveDecision = 'old' | 'door' | 'already';
/** leaving()'s options. */
export interface LeaveOptions {
  readonly noRelist?: boolean;
  /** Why the banner is up, when the door should know (see NoticeCause); only a banner is marked, never a bare leave. */
  readonly cause?: NoticeCause;
}
/**
 * The cause marker on a door banner: 'connection_lost' = an in-world connection loss routed to the door
 * (routeLossToDoor). The door swaps only such a banner for "The server is back" (frontDoor.ts); every other notice stays.
 */
export type NoticeCause = 'connection_lost';

/**
 * Perf marks (tools/perf-login-hitch.ts --door): page times in `performance.now()` ms, null until they happen.
 * window A is `playAt` -> `releasedAt` (Play pressed until runLauncher resolves: the door's idle() plus ACE_RELEASE_MS);
 * window B is `releasedAt` -> `enterAt` (runLauncher resolved until the engine's onEnterWorld override runs, via `noteEnterWorld`);
 * `enterAt` -> `worldAt` is the enter-world round trip and the world pack wait up to the startGame frame (`worldEntered`).
 * `suspendMs` is `door.suspend()`, in that frame or a later one. The doll fields are the select doll's draw count (preview kit
 * `debug.frames()`, via `setDollProbe`) at each mark; null with no doll.
 */
export interface HandoffMarks {
  /** runLauncher called takeLogin(): the engine is parked waiting for Play (set once per wait). */
  takeLoginAt: number | null;
  playAt: number | null;
  releasedAt: number | null;
  /** The engine's onEnterWorld override ran (numbers only: noteEnterWorld). */
  enterAt: number | null;
  worldAt: number | null;
  suspendMs: number | null;
  dollFramesAtPlay: number | null;
  dollFramesAtRelease: number | null;
  dollFramesAtWorld: number | null;
}

export interface HandoffDeps {
  /** The clock of the perf marks (default performance.now()). */
  perfNow?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  now?: () => number;
  /** Play to world with no progress (a list, the server's enter-ready, PlayerCreate, a retry): the door comes back. */
  enterTimeoutMs?: number;
  /** Coming back: wait this long after the engine left before the door lists the account again. */
  refreshDelayMs?: number;
  /** The gap between two ACE sessions of this account (ACE's termination window plus a margin). */
  releaseMs?: number;
  /** What a leave does with the engine's session (default hookLeaveSession: a logoff keeps it). Test seam. */
  leaveSession?: (why: string, h: LeaveSessionAsk) => 'keep' | 'disconnect';
  /** The turn-taking with the world's early shader links (default: the page's). Test seam. */
  links?: DoorLinks;
}

/** What hookLeaveSession asks of the hand-off: a door attached, and the engine's session up (the second is absent on a fake, which counts as not up). */
export type LeaveSessionAsk = Pick<FrontDoorHandoff, 'inCharge'> & Partial<Pick<FrontDoorHandoff, 'engineSessionLive'>>;

/** ACE's 2 s session termination window plus a margin. */
export const ACE_RELEASE_MS = 3_000;
export const ENTER_TIMEOUT_MS = 120_000;
export const REFRESH_DELAY_MS = ACE_RELEASE_MS;

export class FrontDoorHandoff {
  private door: HandoffDoor | null = null;
  private readonly links: DoorLinks;
  private phase: HandoffPhase = 'door';
  private pending: HandoffLogin | null = null;
  private target: number | null = null;
  private entered: number | null = null;
  /** The Play under way is a character's first entry into the world (isFirstPlay); handed out once by takeFirstPlay. */
  private firstPlay = false;
  /** Guids this page has already taken first-play for: a stale summary must not hand the defaults out twice. */
  private readonly firstPlayTaken = new Set<number>();
  private waiter: ((l: HandoffLogin) => void) | null = null;
  private gen = 0;
  private deliveringGen = -1;
  private notice: string | null = null;
  /** The leave under way (in-world loss): the door comes back without the automatic re-list (leaving's noRelist). */
  private noRelist = false;
  /** The cause of the banner the leave under way carries (leaving's `cause`), handed to the door once. */
  private noticeCause: NoticeCause | null = null;
  private leftAt = Number.NEGATIVE_INFINITY;
  /** Where the door's one connection comes from (attachSession); null: none to adopt. */
  private sessionSource: (() => DoorConnection | null) | null = null;
  /** The leave under way kept the session (hookLeaveSession 'keep'): nothing ended, so no release wait follows it. */
  private sessionKept = false;
  private enterTimer: unknown = null;
  private refreshTimer: unknown = null;
  private abortFn: ((message: string) => void) | null = null;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  private readonly now: () => number;
  private readonly enterTimeoutMs: number;
  private readonly refreshDelayMs: number;
  private readonly releaseMs: number;
  private readonly leaveSession: NonNullable<HandoffDeps['leaveSession']>;
  private readonly perfNow: () => number;
  private dollProbe: (() => number | null) | null = null;
  private readonly perfMarks: HandoffMarks = { takeLoginAt: null, playAt: null, releasedAt: null, enterAt: null, worldAt: null, suspendMs: null, dollFramesAtPlay: null, dollFramesAtRelease: null, dollFramesAtWorld: null };

  constructor(deps: HandoffDeps = {}) {
    this.links = deps.links ?? doorLinks;
    this.perfNow = deps.perfNow ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.now = deps.now ?? (() => Date.now());
    this.enterTimeoutMs = deps.enterTimeoutMs ?? ENTER_TIMEOUT_MS;
    this.releaseMs = deps.releaseMs ?? ACE_RELEASE_MS;
    this.leaveSession = deps.leaveSession ?? hookLeaveSession;
    this.refreshDelayMs = Math.max(deps.refreshDelayMs ?? REFRESH_DELAY_MS, this.releaseMs);
  }

  /** bootEntry.ts: the door is mounted; from now on it, not the launcher, signs the player in. */
  attach(door: HandoffDoor): void {
    this.door = door;
    this.phase = 'door';
    if (door.connection) this.attachSession(() => door.connection!());
  }
  /**
   * The door's one connection, as a getter (it is built on the door's first sign-in, so there may be none yet). attach() does this
   * for a door that has a `connection()`; tests and other doors call it directly.
   */
  attachSession(source: (() => DoorConnection | null) | DoorConnection | null): void {
    this.sessionSource = typeof source === 'function' ? source : source ? () => source : null;
  }
  /**
   * main.ts, when it builds its connection: the door's one connection, or null (no door, or the door has none). With a door
   * attached the engine uses THIS object for the whole page, live session or not: its connect() adopts a live session and
   * forwards a fresh login otherwise, so the door never builds a second connection and the engine never keeps its own.
   */
  takeConnection(): DoorConnection | null {
    return this.door ? this.sessionSource?.() ?? null : null;
  }
  /**
   * The door's session can be adopted now: live, past login, at character select, held by the door (not the engine), and, when
   * `login` is given, for that account and password (DoorConnection.canAdopt: the engine's connect() would adopt it).
   */
  sessionAdoptable(login?: { username: string; password: string }): boolean {
    const c = this.takeConnection();
    if (!c || c.owner !== 'door') return false;
    const st = c.session;
    if (!st.live || !st.pastLogin || !st.atCharacterSelect) return false;
    return login ? c.canAdopt(login.username, login.password) : true;
  }
  /** The leave under way (leaving()) keeps the engine's session: hookLeaveSession said 'keep' (a logoff). */
  leaveKeepsSession(): boolean { return this.sessionKept; }
  /** The engine holds the door's connection and its session is up and past login (in the world, or at character select): a logoff can keep it. */
  engineSessionLive(): boolean {
    const c = this.takeConnection();
    return !!c && c.owner === 'engine' && c.session.live && c.session.pastLogin;
  }
  inCharge(): boolean { return this.door !== null; }
  state(): HandoffPhase { return this.phase; }
  /** Play was taken by the engine and the world is not up yet. */
  preWorld(): boolean { return this.door !== null && (this.phase === 'connecting' || this.phase === 'entering'); }
  /** The door is on screen and the engine has no session (Play not taken yet): late session events are not ours. */
  holdsScreen(): boolean { return this.door !== null && (this.phase === 'door' || this.phase === 'pending'); }

  /** The perf marks of the last Play (a copy; see HandoffMarks). */
  get marks(): Readonly<HandoffMarks> { return { ...this.perfMarks }; }
  /** The select doll's draw counter (frontdoor/index.ts wires the preview kit's `debug.frames()`); null result = no doll. */
  setDollProbe(fn: (() => number | null) | null): void { this.dollProbe = fn; }
  /** main.ts, at the top of the onEnterWorld override: stamps the perf mark only (window B ends here). Inert otherwise. */
  noteEnterWorld(): void { if (this.perfMarks.playAt !== null && this.perfMarks.enterAt === null) this.perfMarks.enterAt = this.perfNow(); }
  private doll(): number | null { try { return this.dollProbe ? this.dollProbe() : null; } catch { return null; } }

  /** main.ts: what an enter that stopped making progress does (leaveForLauncher with the message). */
  onAbort(fn: (message: string) => void): void { this.abortFn = fn; }

  /** The door's `onPlay`: once per press (the door locks itself on "Entering Dereth..."). */
  readonly onPlay = (slot: CharacterSlot, session: Readonly<Session>): void => {
    if (!this.door || this.phase !== 'door') return;
    this.cancelRefresh(); // a re-list starting now would be a headless login beside the engine's
    Object.assign(this.perfMarks, { playAt: this.perfNow(), releasedAt: null, enterAt: null, worldAt: null, suspendMs: null, dollFramesAtPlay: this.doll(), dollFramesAtRelease: null, dollFramesAtWorld: null });
    this.pending = { username: session.username, password: session.password, guid: slot.guid, name: slot.name };
    this.firstPlay = isFirstPlay(session, slot.guid) && !this.firstPlayTaken.has(slot.guid);
    this.phase = 'pending';
    this.gen++;
    this.links.played();
    this.armEnterTimer();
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
      // A kept session that has already ended (the door held no record of it and closed it at the release, or it dropped) is an
      // ended one: the normal re-list path, after the release window counted from now.
      const conn = this.takeConnection();
      const gone = this.sessionKept && conn !== null && !conn.session.live;
      const kept = this.sessionKept && !gone;
      if (gone) this.leftAt = this.now();
      this.sessionKept = false; // read once: the next leave decides again (a stale 'kept' must not skip a later re-list)
      this.backToDoor(this.notice, !kept, kept);
    }
    this.notice = null;
    this.perfMarks.takeLoginAt = this.perfNow();
    return new Promise<HandoffLogin>((resolve) => { this.waiter = resolve; this.deliver(); });
  }

  /**
   * main.ts, at the first PlayerDescription of a session: true exactly once for a brand-new character the door sent in
   * (the new-character HUD defaults apply then). False with no door, for an existing character, and on every later call.
   */
  takeFirstPlay(): boolean {
    if (!this.door || !this.firstPlay || (this.phase !== 'connecting' && this.phase !== 'entering' && this.phase !== 'world')) return false;
    const guid = this.target ?? this.entered;
    this.firstPlay = false;
    if (guid === null || this.firstPlayTaken.has(guid)) return false;
    this.firstPlayTaken.add(guid);
    return true;
  }

  /** Engine progress toward the world (the server's enter-ready, PlayerCreate, an enter retry): the timeout restarts. */
  progress(): void { if (this.door && (this.phase === 'pending' || this.preWorld())) this.armEnterTimer(); }

  /** main.ts, on every CharacterList. `resuming`: the engine's automatic resume of a drop, read before takeListResume. */
  characterList(slots: readonly EngineSlot[], o: { resuming: boolean }): ListDecision {
    if (!this.door) return null;
    const find = (guid: number | null): EngineSlot | null => {
      const s = slots.find((x) => parseInt(x.id, 10) === guid);
      return s && (s.deleteTime ?? 0) === 0 ? s : null;
    };
    switch (this.phase) {
      case 'entering':
        // Entering: a second list is dropped (as before), unless it is the list of the engine's resume of a drop
        // before the world, which enters the chosen character again.
        if (!o.resuming) return { kind: 'ignore' };
      // falls through
      case 'connecting': {
        this.phase = 'entering';
        this.armEnterTimer();
        const slot = find(this.target);
        return slot ? { kind: 'enter', slot } : { kind: 'missing', message: HANDOFF_COPY.characterMissing };
      }
      case 'world':
        // The engine resumes a drop on its own; when the character is gone that resume would end on the old select.
        if (o.resuming && find(this.entered)) return null;
        return { kind: 'door' };
      default: return { kind: 'ignore' }; // the door is up: a late list from the session just closed
    }
  }

  /** main.ts: the world is shown. The door goes away until the player comes back. */
  worldEntered(): void {
    // Only an enter of ours that is still under way: a late game start after an abort must not hide the door over a
    // dead session.
    if (!this.preWorld()) return;
    this.cancelEnterTimer();
    this.phase = 'world';
    this.entered = this.target;
    this.target = null;
    const t0 = this.perfNow();
    this.perfMarks.dollFramesAtWorld = this.doll();
    this.perfMarks.worldAt = t0;
    // The door stays until the tunnel behind it has a picture (doorLinks.ts).
    const door = this.door!, gen = this.gen;
    this.links.holdDoor(() => {
      if (this.door !== door || this.gen !== gen) return;
      const at = this.perfNow();
      door.suspend();
      this.perfMarks.suspendMs = this.perfNow() - at;
    });
  }

  /**
   * main.ts leaveForLauncher. 'old': no door, the old path. 'door': the door takes over (the refusal, if any, is its
   * banner). 'already': the door is up with no engine session, so this leave has nothing to do (no second runLauncher).
   * `noRelist`: the door keeps its cached character list and its banner and starts no session operation by itself
   * (the re-list would log the SAME account in again behind the player's back, booting another tab that took it and
   * overwriting the banner when the server is down); the player's Play still logs in fresh.
   */
  leaving(refusal?: string, opts?: LeaveOptions, why = ''): LeaveDecision {
    if (!this.door) return 'old';
    if (this.holdsScreen()) return 'already';
    if (refusal !== undefined) this.notice = refusal;
    this.noRelist = opts?.noRelist === true;
    this.noticeCause = opts?.cause ?? null;
    // Only a session this leave actually disconnects starts ACE's termination window: a kept one needs no wait after it.
    this.sessionKept = this.leaveSession(why, this) === 'keep';
    if (!this.sessionKept) this.leftAt = this.now();
    return 'door';
  }

  /** A login that does not go through the launcher (URL login, era reload): the door steps aside for the page. */
  abandon(): void {
    this.noRelist = false;
    this.noticeCause = null;
    this.cancelEnterTimer();
    this.cancelRefresh();
    // The page logs in on its own: a session the door still holds is ended, so that login is the fresh one of before.
    const conn = this.takeConnection();
    const d = this.door;
    this.links.arrived();
    this.door = null;
    this.sessionSource = null;
    this.pending = null;
    this.firstPlay = false;
    this.waiter = null;
    if (conn) { try { conn.releaseToDoor({ keep: false }); } catch (e) { console.error('[DreamWeave] ending the door session failed', e); } }
    d?.dispose();
  }

  // -- internals ---------------------------------------------------------------------------------------------

  /**
   * `engineEnded`: an engine session existed and just ended (the door's next session waits ACE_RELEASE_MS after it). `kept`: the
   * session stayed up (a logoff): the door lists the account from the post-logoff CharacterList (DoorSession.onRelist), so no
   * re-list is asked for and no wait follows.
   */
  private backToDoor(notice: string | null, engineEnded: boolean, kept = false): void {
    const door = this.door!;
    this.cancelEnterTimer();
    this.cancelRefresh();
    this.links.arrived(); // a door still held over the engine is put away before it comes back, so that it comes back as always
    this.phase = 'door';
    this.target = null;
    this.pending = null;
    this.firstPlay = false;
    this.gen++;
    const cause = notice !== null ? this.noticeCause ?? undefined : undefined;
    this.noticeCause = null;
    door.resume({ notice, engineEnded, cause });
    // An in-world loss: no automatic re-list (leaving's noRelist). Play still waits out ACE_RELEASE_MS (deliver).
    const noRelist = this.noRelist;
    this.noRelist = false;
    if (noRelist || kept) return;
    // The account is listed again once the server has let go of the engine's session (ACE_RELEASE_MS).
    const wait = Math.max(this.refreshDelayMs, this.leftAt + this.releaseMs - this.now());
    this.refreshTimer = this.setTimer(() => {
      this.refreshTimer = null;
      if (this.door === door && this.phase === 'door') void door.refresh();
    }, wait);
  }

  /**
   * Hand a pressed Play to a waiting runLauncher. A live session the engine can adopt (sessionAdoptable) needs no wait at all: no
   * login follows, so there is nothing for ACE to release. Otherwise a fresh login follows: after the door's own session operations and
   * the last session this page ended (the engine's, when its leave disconnected it).
   */
  private deliver(): void {
    const door = this.door;
    const gen = this.gen;
    if (!door || !this.pending || !this.waiter || this.deliveringGen === gen) return;
    this.deliveringGen = gen;
    const stale = (): boolean => this.door !== door || this.gen !== gen || this.phase !== 'pending';
    const adopt = this.sessionAdoptable(this.pending);
    const ready = adopt ? Promise.resolve() : door.idle().catch(() => undefined);
    void ready.then(async () => {
      const wait = adopt ? 0 : this.leftAt + this.releaseMs - this.now();
      if (wait > 0 && !stale()) await new Promise<void>((r) => { this.setTimer(r, wait); });
      if (stale()) return;
      const login = this.pending;
      const resolve = this.waiter;
      if (!login || !resolve) return;
      this.cancelRefresh();
      this.perfMarks.releasedAt = this.perfNow();
      this.perfMarks.dollFramesAtRelease = this.doll();
      this.pending = null;
      this.waiter = null;
      this.target = login.guid;
      this.phase = 'connecting';
      this.armEnterTimer();
      resolve(login);
    });
  }

  private armEnterTimer(): void {
    this.cancelEnterTimer();
    this.enterTimer = this.setTimer(() => {
      this.enterTimer = null;
      if (!this.door) return;
      // Still waiting for our own sessions: nothing of the engine's to end, the door comes back by itself.
      if (this.phase === 'pending') { this.backToDoor(HANDOFF_COPY.enterTimedOut, false); return; }
      if (this.preWorld()) this.abortFn?.(HANDOFF_COPY.enterTimedOut);
    }, this.enterTimeoutMs);
  }

  private cancelEnterTimer(): void { if (this.enterTimer !== null) { this.clearTimer(this.enterTimer); this.enterTimer = null; } }
  private cancelRefresh(): void { if (this.refreshTimer !== null) { this.clearTimer(this.refreshTimer); this.refreshTimer = null; } }
}

/** The page's one instance. */
export const frontDoorHandoff = new FrontDoorHandoff();

// ---------------------------------------------------------------------------------------------------------------
// main.ts's decisions at each hook, as pure functions of the controller's answers. With no door attached every one
// returns the value that leaves main.ts on its old path.

type Controller = Pick<FrontDoorHandoff, 'inCharge' | 'preWorld' | 'holdsScreen'>;

/**
 * main.ts, where it builds its connection: the door's one DoorConnection (the engine adopts the door's session through it), or null
 * to build its own as before (no door, or the door has no connection). Not conditional on a live session: with a door attached the
 * page has exactly one connection object, and a session that is no longer adoptable is logged in fresh on that same object.
 */
export function hookAdoptConnection(h: Pick<FrontDoorHandoff, 'takeConnection'>): DoorConnection | null {
  return h.takeConnection();
}

/**
 * What a leave does with the session the engine holds: 'disconnect' ends it (CharacterLogOff + Disconnect; the door signs in fresh
 * after ACE_RELEASE_MS), 'keep' hands it back to the door still up. Only the logoff leave ('exit_logoff': Log Out and Exit Game both
 * end in ACE's CharacterLogOff, which returns the session to character select) keeps it, and only while the engine's session is up
 * and past login (engineSessionLive). Every other leave (refused, drop, error, world box, URL login, era reload, abandon) ends it, and
 * with no door there is nothing to keep: 'disconnect'.
 */
export function hookLeaveSession(why: string, h: LeaveSessionAsk): 'keep' | 'disconnect' {
  return why === 'exit_logoff' && h.inCharge() && h.engineSessionLive?.() === true ? 'keep' : 'disconnect';
}

/**
 * leaveForLauncher's session end, after leaving() decided (hookLeaveSession): with the door's connection, hand it back to the door
 * (releaseToDoor, which ends the session unless the leave keeps it); `disconnect` is the old path (no door, no connection): the
 * engine's own aceConnection.disconnect().
 */
export function hookLeaveEnd(h: Pick<FrontDoorHandoff, 'inCharge' | 'takeConnection' | 'leaveKeepsSession'>, disconnect: () => void): void {
  const conn = h.inCharge() ? h.takeConnection() : null;
  if (!conn) { disconnect(); return; }
  conn.releaseToDoor({ keep: h.leaveKeepsSession() });
}

/** The delay before the engine's connect after a launcher: 0 when it adopts the door's live session (nothing to wait out), else `defaultMs`. */
export function hookConnectDelay(conn: Pick<DoorConnection, 'canAdopt'> | null, account: string, password: string, defaultMs: number): number {
  return hookConnectAdopts(conn, account, password) ? 0 : defaultMs;
}

/**
 * Whether the engine's connect(account, password) is an adoption of the door's live session (nothing is sent), asked before the
 * connect, for the telemetry that must not count it as a login (PreworldReporter.sessionAdopted). False with no door connection.
 */
export function hookConnectAdopts(conn: Pick<DoorConnection, 'canAdopt'> | null, account: string, password: string): boolean {
  return conn !== null && conn.canAdopt(account, password);
}

/** case 'characterList' / 'serverName': drop an event of the session that just closed (launcher up, or the door up). */
export function hookDropSessionEvent(launcherActive: boolean, h: Controller): boolean {
  return launcherActive || h.holdsScreen();
}

/** CharacterLogOff: leave for the launcher (Exit Game's logoff, or any logoff while the door is in charge). */
export function hookLogOffLeaves(exitToLauncherAfterLogOff: boolean, h: Controller): boolean {
  return exitToLauncherAfterLogOff || h.inCharge();
}

/** A pre-world ServerDied or char-select CharacterError: back to the door instead of the engine's own screen. */
export function hookPreWorldFailureToDoor(h: Controller): boolean {
  return h.preWorld();
}

/** The login skips the launcher (URL login, era reload): the door is abandoned. */
export function hookSkipsDoor(pendingEraLogin: boolean, urlAutoLogin: boolean, h: Controller): boolean {
  return h.inCharge() && (pendingEraLogin || urlAutoLogin);
}

/**
 * The door's banner for a lost connection or an ended account session. The engine's Disconnected texts carry advice
 * that sends the player to another world (RETRY_OR_OTHER_WORLD_HINT and kin in ui/ConnectionNotices.ts, the proxy and
 * DAT-mismatch hints in session/AccountBoot.ts); the DreamWeave door has one world, so it is cut sentence by sentence:
 * ", or pick another world" goes from the sentence it ends ("Try again in a minute, or pick another world." becomes
 * "Try again in a minute."), and a sentence that is still advice to pick another world goes whole, while the
 * explanation sentences before it stay. The banner renders through textContent (select/selectView.ts), which collapses
 * the "\n\n" paragraph break into run-together sentences, so the paragraphs are joined with one space here instead.
 * When nothing is left the text stays as it was.
 * TODO(owner copy): the banner is the engine's text minus the advice, not door copy.
 */
export function doorBannerText(text: string): string {
  const sentences = text.split(/\n\n+/)
    .flatMap((p) => p.split(/(?<=[.!?])\s+/))
    .map((x) => x.replace(/,?\s+or pick another world\b/gi, '').trim())
    .filter((x) => x !== '' && !/\bpick another world\b/i.test(x));
  const out = sentences.join(' ').trim();
  return out === '' ? text : out;
}

/** What the engine lost when it reached the door route: `account` = the server or another login ended the session. */
export interface DoorLoss { readonly text: string; readonly account: boolean }

/** The two steps routeLossToDoor orders: close the world's telemetry and state, then leave for the door. */
export interface DoorLossSteps {
  /** The bookkeeping raiseServerDied does for a dead session, naming the REAL end cause. Runs first. */
  recordEnd(): void;
  /** main.ts leaveForLauncher. */
  leave(why: 'refused' | 'connection_lost' | 'account_ended', banner: string, opts?: LeaveOptions): void;
}

/** What main.ts hands makeDoorLossSteps: the pieces raiseServerDied tears down for a dead session. */
export interface DoorLossDeps {
  /** The automatic world resume is over (main.ts `worldResumePending = false`). */
  clearResumePending(): void;
  worldSession: Pick<WorldSession, 'left'>;
  /** The caller's real end cause and network diagnostics (raiseServerDied's endCause / net); none for a bare loss. */
  drop: Parameters<WorldSession['left']>[1];
  pingLatencyTracker: { reset(): void };
  /** The connection indicator off (gameUI.setIndicatorActive('connection', false)). */
  connectionIndicatorOff(): void;
  /** main.ts leaveForLauncher. */
  leaveForLauncher: DoorLossSteps['leave'];
}

/** The steps main.ts gives routeLossToDoor: raiseServerDied's bookkeeping for a dead session, then the leave. */
export function makeDoorLossSteps(d: DoorLossDeps): DoorLossSteps {
  return {
    recordEnd: () => {
      d.clearResumePending();
      d.worldSession.left('disconnected', d.drop);
      d.pingLatencyTracker.reset();
      d.connectionIndicatorOff();
    },
    leave: d.leaveForLauncher,
  };
}

/**
 * raiseServerDied with the door attached (in the world or before it): the door replaces the engine's Disconnected
 * screen, with the loss text as its banner, and the player presses Play again. False with no door: main.ts takes its
 * old path. `recordEnd` runs before `leave` because the world telemetry keeps only the FIRST `left` of a session
 * (WorldReporter.left returns at once once enterAt is null): leaveForLauncher's own `endCause: 'local'` would
 * otherwise replace the real cause. While the door already holds the screen (a second loss event for the same end)
 * nothing is recorded again; `leave` itself answers 'already'.
 *
 * An IN-WORLD loss never triggers an automatic headless login: it leaves with `noRelist`, so the door keeps its cached
 * list and the banner until Play. After an account-level end (another tab took the account) a re-list would boot that
 * tab and retry "account in use" for up to 130 s behind accountTabGuard; after a lost connection the server is likely
 * down and a failing re-list would overwrite the banner. A pre-world refusal keeps its re-list.
 */
export function routeLossToDoor(h: Controller, loss: DoorLoss, steps: DoorLossSteps): boolean {
  if (!h.inCharge()) return false;
  const preWorld = h.preWorld();
  if (!h.holdsScreen()) steps.recordEnd();
  steps.leave(preWorld ? 'refused' : loss.account ? 'account_ended' : 'connection_lost', doorBannerText(loss.text), preWorld ? undefined : { noRelist: true, cause: loss.account ? undefined : 'connection_lost' });
  return true;
}

/**
 * leaveForLauncher's reload for a pending update: not on the in-world loss route (noRelist). That reload would be
 * silent (the banner is lost with the page) and the reloaded page could list the account headlessly, so the reload
 * waits for the next natural break (a logout, a refusal dialog, Quit Game).
 */
export function hookLeaveMayReload(doorTakesOver: boolean, opts?: LeaveOptions): boolean {
  return !(doorTakesOver && opts?.noRelist === true);
}
