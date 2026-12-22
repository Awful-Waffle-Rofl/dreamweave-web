/**
 * DreamWeave front door: the door's ONE ACE session.
 *
 * Every extra login races ACE releasing the one before it, so sign-in, character create and the re-list (summaries) share one
 * session, and the engine enters the world on it. DoorSession owns the door's one connection (a DoorConnection, around the same
 * Worker-hosted connection factory the engine uses) and runs the cores (headlessSession.ts signInOn / createOn / summariesOn)
 * on it: one inner connect per sign-in, however many creates, re-lists and Back presses follow. README.md ("One ACE session per
 * sign-in") describes the whole life of the session.
 *
 * WHAT IT DOES
 *  - signIn(o): a fresh login (the one inner connect), CharacterList, summaries, DDD end (signInOn awaitDdd).
 *  - refresh(o): summaries on the live session, at least SUMMARIES_MIN_GAP_MS after the previous summaries request
 *    (ACE's DreamWeaveCharacterSummariesHandler silently drops a request closer than 2 s to the last one), so a
 *    refresh that comes too soon waits instead of being dropped. A session that ended since is signed in again first.
 *    The characters it reports are the sign-in's list plus the ones created since (ACE sends no new CharacterList).
 *  - create(o): createOn on the live session (dddEnded), after a sign-in when none is live. A refused name keeps the
 *    session for the next attempt; any other failure ends it (the next attempt signs in fresh).
 *  - signOut(): ends the session (CharacterLogOff + Disconnect through DoorConnection) and bumps the epoch so results
 *    that arrive later are dropped.
 *  - yieldToEngine(): what Play does: door work still queued or running is dropped, the SESSION stays up, and the engine
 *    adopts it (DoorConnection.connect). When the engine hands the session back ended (DoorConnection.releaseToDoor keep:false),
 *    onRelease clears this object's flags, so the next sign-in is fresh and waits ACE_RELEASE_MS from that end.
 *  All of them run through ONE queue: the cores must never overlap on a connection.
 *
 * WHEN THE SESSION ENDS BY ITSELF (onEnd; none of these logs in again: the next user action signs in fresh)
 *  - the server went away (a boot, a restart, a dropped socket, serverTimeout): banner "The connection to the server has
 *    been lost!" (the engine's text, minus its advice: handoff.ts doorBannerText); frontDoor.ts marks it so the door's
 *    "The server is back" swap applies;
 *  - a second tab (or window) took the account: ACE boots this session with CharacterError.Logon after the login (latest login
 *    wins, ACE's account_login_boots_in_use), then closes it: banner TODO_COPY.accountTakenElsewhere, cause account_ended, NOT
 *    marked as a server drop. An AccountBoot message (an admin or GDL boot) is the same cause with TODO_COPY.accountInUse;
 *  - AccountBanned: the sign-in failure line for a ban;
 *  - the idle cap (DOOR_IDLE_CAP_MS, 30 min with no door operation while the door owns the session): ends the session
 *    QUIETLY (no banner: nothing went wrong, the player simply sat there); the next action signs in fresh;
 *  - pagehide while the door owns the session: the session is closed (best effort: the page is going away), quietly.
 *
 * ACE keeps a session for 2 s after it ends and answers a login inside that window with "two accounts logged on". The
 * door's gate (frontDoor.ts) spaces a fresh login after any end it sees; DoorSession ALSO never connects within
 * ACE_RELEASE_MS of its own last end (a refresh waiting out the summaries gap while the session dies, a pagehide
 * restored from the back/forward cache). Neither wait ever applies to a live session.
 *
 * `connection` is the DoorConnection the engine adopts (handoff.ts takeConnection -> main.ts): never build another connection.
 */
import {
  createConnection, EOR_LOGIN_PROFILE, GameMessageOpcode, parseCharacterList,
  type ConnectionEvent, type ConnectionListener, type NetConnection,
} from '@ac/network';
import { CharacterError } from '@ac/shared';
import { diagnosticsOn } from '../diagnostics.js';
import { createNetConnection } from '../../network/NetWorkerClient.js';
import { connectionLostText } from '../../ui/ConnectionNotices.js';
import { rynthConnection } from '../rynthlink/runtime.js';
import {
  createOn, signInOn, summariesOn,
  type CharacterSlot, type CreateOutcome, type FailureReason, type HeadlessConnection, type HeadlessCreateOptions, type HeadlessListOptions, type ListOutcome, type SignedIn,
} from '../onboarding/headlessSession.js';
import { TODO_COPY, fill } from './copy.js';
import { DoorConnection, type DoorView } from './doorConnection.js';
import { ACE_RELEASE_MS, doorBannerText } from './handoff.js';

/** No door operation for this long while the door owns the session: the session is closed (owner ruling). */
export const DOOR_IDLE_CAP_MS = 30 * 60_000;

/**
 * The least gap between two summaries requests on one session. ACE drops a request that arrives within 2 s of the last
 * one without answering (DreamWeaveCharacterSummariesHandler, [rec] architect read of ACE origin/master); the margin
 * covers network jitter, which can shrink the gap the server sees below the gap we sent them at.
 */
export const SUMMARIES_MIN_GAP_MS = 2_250;

/**
 * How long a kept session (a logoff) waits for ACE's post-logoff CharacterList. ACE sends CharacterLogOff, CharacterList and
 * ServerName back to back from one method (Session.SendFinalLogOffMessages, after the logout animation has played out: the
 * engine only sees CharacterLogOff once that is over), with CheckCharactersForDeletion (a database pass) between the first two.
 * So the list follows within a network round trip plus that pass; 5 s covers a slow database and a slow link, and is short
 * enough that a session ACE never put back at select (shutdown in progress) is not left standing behind a stale list.
 */
export const LOGOFF_LIST_WAIT_MS = 5_000;

/** Why the session ended without the door asking for it. `logoff_not_kept`: a kept session could not be handed back (no post-logoff list in time, or the door held no record of it). */
export type DoorEndCause = 'connection_lost' | 'account_ended' | 'banned' | 'idle' | 'page_hidden' | 'logoff_not_kept';

/** The account's characters as the post-logoff CharacterList reports them. */
export interface DoorRelist { accountName: string; characters: CharacterSlot[]; slotCount: number }

export interface DoorEnd {
  cause: DoorEndCause;
  /** The error banner for the select screen, or null for a quiet end (idle cap, pagehide). */
  banner: string | null;
}

/** What frontDoor.ts needs from the door's session (DoorSession implements it; tests pass a fake). */
export interface DoorSessionPort {
  /** A signed-in session is up (false while a sign-in is still running). It stays true while the engine owns the session. */
  readonly live: boolean;
  /**
   * Play: drop door work still queued or running and leave the session up for the engine to adopt (see DoorSession.yieldToEngine).
   * True when it had to close a sign-in still under way (that session ended now: the release wait counts from it).
   */
  yieldToEngine?(): boolean;
  /** End the session now (CharacterLogOff + Disconnect) and drop queued work. True when a session was up or starting. */
  signOut(): boolean;
  /** The door's one connection (null before the first sign-in): what the engine adopts. */
  readonly connection?: DoorConnection | null;
  /** Called when the session ends without the door asking (see DoorEndCause). Returns an unsubscribe. */
  onEnd(fn: (end: DoorEnd) => void): () => void;
  /** Called with the post-logoff CharacterList of a session the engine handed back kept (a logoff). Returns an unsubscribe. */
  onRelist?(fn: (list: DoorRelist) => void): () => void;
}

export interface DoorSessionOptions {
  /** The wrapped connection's factory (default: the engine's createNetConnection, Worker-hosted, EOR login profile). Test seam. */
  makeConnection?: (url: string) => NetConnection;
  /** Where pagehide is heard (default: the page's window; null: nowhere). Test seam. */
  win?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  idleCapMs?: number;
  /** How long a kept session waits for the post-logoff CharacterList (default LOGOFF_LIST_WAIT_MS). Test seam. */
  listWaitMs?: number;
  /** The clock of the release wait and the summaries gap (default Date.now / setTimeout). Test seam; the idle cap's timer is always setTimeout. */
  clock?: { now(): number; sleep(ms: number): Promise<void> };
}

/**
 * The same factory the engine uses (main.ts), with the headless path's login profile. This connection is the engine's after
 * Play, and `eventDiag` is fixed when the worker is created (NetCommand init; no later setter), so it takes the value main.ts
 * passes for the engine: diagnosticsOn() (off in the DreamWeave edition unless ?diag=1).
 */
function defaultMakeConnection(url: string): NetConnection {
  // RynthLink (../rynthlink/runtime.ts): tapped here, inside DoorConnection, before any other listener; itself when the switch is off.
  return rynthConnection(createNetConnection(url, {
    search: typeof window !== 'undefined' ? window.location.search : '',
    loginProfile: EOR_LOGIN_PROFILE,
    eventDiag: diagnosticsOn(),
    inThread: (u) => createConnection(u, { loginProfile: EOR_LOGIN_PROFILE }),
  }).connection);
}

/** A phase callback the caller wrote must not break the core that calls it. */
function guarded<P>(fn: ((p: P) => void) | undefined): ((p: P) => void) | undefined {
  return fn ? (p) => { try { fn(p); } catch (e) { console.error('[DreamWeave] a door phase callback threw', e); } } : undefined;
}

/** Create failures the server answered deterministically: the session is still good (createOn: no_slot before the send, the others from the response). */
const KEEP_AFTER_CREATE_FAILURE: ReadonlySet<FailureReason> = new Set<FailureReason>(['no_slot', 'rejected', 'heritage_unavailable', 'database']);

interface SignedState { username: string; password: string; url: string; info: SignedIn }

export class DoorSession implements DoorSessionPort {
  private conn: DoorConnection | null = null;
  private view: DoorView | null = null;
  /** A signed-in session is up (set when signInOn resolves `listed`, cleared by every end). */
  private liveFlag = false;
  /** A connect was issued and the session has not ended since (covers a sign-in still running). */
  private active = false;
  private signed: SignedState | null = null;
  private epoch = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private lastSummariesAt = Number.NEGATIVE_INFINITY;
  private endedAt = Number.NEGATIVE_INFINITY;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly endListeners = new Set<(end: DoorEnd) => void>();
  private readonly relistListeners = new Set<(list: DoorRelist) => void>();
  /** A kept session is waiting for the post-logoff CharacterList; the timer ends it when none comes. */
  private listTimer: ReturnType<typeof setTimeout> | null = null;
  /** The listeners the running core registered through coreView(): signOut ends them at once instead of leaving them to their timeouts. */
  private readonly coreListeners = new Set<ConnectionListener>();
  private readonly idleCapMs: number;
  private readonly win: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  private readonly onPageHide = (): void => this.pageHidden();
  private readonly watch: ConnectionListener = (e) => this.onSessionEvent(e);
  private unsubRelease: (() => void) | null = null;

  constructor(private readonly opts: DoorSessionOptions = {}) {
    this.idleCapMs = opts.idleCapMs ?? DOOR_IDLE_CAP_MS;
    this.win = opts.win === undefined ? (typeof window !== 'undefined' ? window : null) : opts.win;
  }

  get live(): boolean { return this.liveFlag; }

  /**
   * The one connection, once a sign-in has built it (null before). The engine adopts this object (handoff.ts takeConnection):
   * never build another connection for the door.
   */
  get connection(): DoorConnection | null { return this.conn; }

  onEnd(fn: (end: DoorEnd) => void): () => void {
    this.endListeners.add(fn);
    return () => { this.endListeners.delete(fn); };
  }

  onRelist(fn: (list: DoorRelist) => void): () => void {
    this.relistListeners.add(fn);
    return () => { this.relistListeners.delete(fn); };
  }

  // -- operations -------------------------------------------------------------------------------------------------

  /** A fresh login and CharacterList (with summaries when asked). Exactly one inner connect. Never rejects. */
  signIn(o: HeadlessListOptions): Promise<ListOutcome> {
    return this.enqueue((ep) => this.signInLocked(o, ep), () => ({ kind: 'unreachable' }));
  }

  /** Summaries on the live session (spaced); a fresh sign-in when none is live. Never rejects. */
  refresh(o: HeadlessListOptions): Promise<ListOutcome> {
    return this.enqueue((ep) => this.refreshLocked(o, ep), () => ({ kind: 'unreachable' }));
  }

  /** A character create on the live session; a sign-in first when none is live. Never rejects. */
  create(o: HeadlessCreateOptions): Promise<CreateOutcome> {
    return this.enqueue((ep) => this.createLocked(o, ep), () => ({ kind: 'unreachable' }));
  }

  /**
   * Play: the engine takes the session. Work queued behind this call is skipped (stale epoch) and a core still running is
   * ended, as signOut() does, but a session that is signed in stays up and so does `live`. The idle cap stops (the engine owns it
   * now). A sign-in still under way is closed (returns true): only a session past its CharacterList can be adopted.
   */
  yieldToEngine(): boolean {
    this.epoch++;
    this.stopIdle();
    this.stopListWait(); // the engine takes the session again: the list the door waited for is its business now
    // A sign-in still under way never reached the character list: nothing to adopt, and its socket must not outlive Play (the
    // engine logs in fresh, after the release wait counted from this end).
    const unfinished = this.active && !this.liveFlag;
    if (unfinished) this.endSession();
    this.abortCores();
    return unfinished;
  }

  /** The door asked for the end (sign out, dispose). True when a session was up or starting. */
  signOut(): boolean {
    this.epoch++;
    const was = this.active || this.liveFlag;
    this.endSession();
    this.abortCores();
    return was;
  }

  dispose(): void {
    this.signOut();
    this.win?.removeEventListener('pagehide', this.onPageHide);
    this.endListeners.clear();
    this.relistListeners.clear();
    this.unsubRelease?.();
    this.conn?.dispose();
  }

  // -- the queue --------------------------------------------------------------------------------------------------

  /** One at a time. Work queued before a signOut() is skipped (its epoch is stale when it reaches the front). */
  private enqueue<T>(run: (epoch: number) => Promise<T>, skipped: () => T): Promise<T> {
    const ep = this.epoch;
    const p = this.chain.then(() => (ep !== this.epoch ? skipped() : run(ep).catch((e) => { console.error('[DreamWeave] a door session operation failed', e); return skipped(); })));
    this.chain = p.then(() => undefined, () => undefined);
    return p;
  }

  // -- the operations, inside the queue ---------------------------------------------------------------------------

  private liveFor(o: { url: string; username: string; password: string }): boolean {
    const s = this.signed;
    return this.liveFlag && !!s && s.username === o.username && s.password === o.password && s.url === o.url;
  }

  private async signInLocked(o: HeadlessListOptions, ep: number): Promise<ListOutcome> {
    this.ensureConnection(o.url);
    this.stopIdle();
    if (this.active) this.endSession(); // a live session of another account (or url): ended properly before the new login
    await this.awaitRelease();
    if (ep !== this.epoch) return { kind: 'unreachable' };
    const out = await signInOn(this.coreView(), {
      username: o.username,
      timeouts: o.timeouts,
      withSummaries: o.withSummaries,
      awaitDdd: true, // a dat mismatch surfaces here, and createOn can go at once (dddEnded)
      onPhase: guarded(o.onPhase),
      connect: () => { this.active = true; this.view!.connect(o.username, o.password); },
    });
    if (ep !== this.epoch) return { kind: 'unreachable' }; // signed out meanwhile: signOut already ended the session
    if (out.kind !== 'listed') { this.endSession(); return out; } // a failed sign-in ends the session it opened
    this.signed = {
      username: o.username, password: o.password, url: o.url,
      info: { accountName: out.accountName, characters: out.characters.map((c) => ({ ...c })), slotCount: out.slotCount },
    };
    this.liveFlag = true;
    if (o.withSummaries) this.lastSummariesAt = this.now();
    this.armIdle();
    return out;
  }

  private async refreshLocked(o: HeadlessListOptions, ep: number): Promise<ListOutcome> {
    if (!this.liveFor(o)) return this.signInLocked({ ...o, withSummaries: true }, ep);
    this.stopIdle();
    await this.waitSummariesGap();
    if (ep !== this.epoch) return { kind: 'unreachable' };
    if (!this.liveFor(o)) return this.signInLocked({ ...o, withSummaries: true }, ep); // ended while it waited
    this.lastSummariesAt = this.now();
    const summaries = await summariesOn(this.coreView(), { summariesMs: o.timeouts?.summariesMs });
    if (ep !== this.epoch) return { kind: 'unreachable' };
    const s = this.signed;
    if (!this.liveFlag || !s) return { kind: 'failed', reason: 'connection_lost' }; // ended while it asked
    this.armIdle();
    return { kind: 'listed', accountName: s.info.accountName, characters: s.info.characters.map((c) => ({ ...c })), slotCount: s.info.slotCount, summaries };
  }

  private async createLocked(o: HeadlessCreateOptions, ep: number): Promise<CreateOutcome> {
    if (!this.liveFor(o)) {
      const out = await this.signInLocked({ url: o.url, username: o.username, password: o.password, timeouts: o.timeouts, onPhase: o.onPhase ? () => o.onPhase!('connecting') : undefined }, ep);
      if (out.kind !== 'listed') return out; // unreachable / failed: the same shapes as CreateOutcome's
    }
    const s = this.signed;
    if (ep !== this.epoch || !this.liveFlag || !s) return { kind: 'failed', reason: 'connection_lost' };
    this.stopIdle();
    const r = await createOn(this.coreView(), {
      characterName: o.characterName,
      buildMessage: o.buildMessage,
      signedIn: { ...s.info, characters: s.info.characters.map((c) => ({ ...c })), dddEnded: true },
      timeouts: o.timeouts,
      onPhase: guarded(o.onPhase),
    });
    if (ep !== this.epoch) return r; // signed out meanwhile: the session is already ended
    if (r.kind === 'created') this.noteCreated(s, r.name, r.guid);
    // The server answered and the session is fine (a refused name, a full account, a rejected or unavailable create): the
    // character list the sign-in saw stays good, so the next attempt reuses the session. Only a create that got no answer
    // (timeout), a lost link and the unreachable family end it.
    if (r.kind === 'created' || r.kind === 'name_in_use' || r.kind === 'name_banned' || (r.kind === 'failed' && KEEP_AFTER_CREATE_FAILURE.has(r.reason))) this.armIdle();
    else this.endSession();
    return r;
  }

  /** ACE sends no new CharacterList after a create: the character joins the one this session reports and creates against. */
  private noteCreated(s: SignedState, name: string, guid: number): void {
    if (s.info.characters.some((c) => c.guid === guid)) return;
    const slot: CharacterSlot = { guid, name, deleted: false };
    s.info.characters.push(slot);
  }

  // -- the connection ---------------------------------------------------------------------------------------------

  private ensureConnection(url: string): void {
    if (!this.conn) {
      const inner = (this.opts.makeConnection ?? defaultMakeConnection)(url);
      this.conn = new DoorConnection(inner, { doorProfile: EOR_LOGIN_PROFILE, releaseMs: ACE_RELEASE_MS });
      this.view = this.conn.door();
      this.unsubRelease = this.conn.onRelease((o) => this.engineReleased(o));
      this.view.on(this.watch);
      this.win?.addEventListener('pagehide', this.onPageHide);
    } else if (this.conn.bridgeUrl !== url) this.conn.setUrl(url);
  }

  /**
   * The view the cores drive: the door view, with the listeners it hands out recorded so signOut() can end a core that is
   * waiting on a connection that will not report (a login retry between two sockets reports nothing).
   */
  private coreView(): HeadlessConnection {
    const v = this.view!;
    const listeners = this.coreListeners;
    return {
      get datIterations() { return v.datIterations; },
      set datIterations(x) { v.datIterations = x; },
      on: (l) => { listeners.add(l); v.on(l); },
      off: (l) => { listeners.delete(l); v.off(l); },
      connect: (a, p) => v.connect(a, p),
      disconnect: () => v.disconnect(),
      sendMessage: (b, q) => v.sendMessage(b, q),
    };
  }

  private abortCores(): void {
    const synthetic: ConnectionEvent = { type: 'disconnected', everOpened: false, deliberate: true };
    for (const l of [...this.coreListeners]) { try { l(synthetic); } catch (e) { console.error('[DreamWeave] a door core listener threw', e); } }
  }

  /**
   * The engine handed the session back (DoorConnection.releaseToDoor). keep:false = it is over (the engine's leave ended it): the
   * flags clear and the end is stamped, so a sign-in after it waits ACE_RELEASE_MS. keep:true = still up, the door owns it again
   * (a logoff): the idle cap re-arms and the session waits for ACE's post-logoff CharacterList (expectList).
   */
  private engineReleased(o: { keep: boolean }): void {
    if (o.keep) {
      // A session the door held no record of (it ended earlier and the engine logged in fresh on the connection) has no credentials
      // here to re-list or re-adopt with: it ends, quietly, and the door lists the account again after the release wait.
      if (!this.liveFlag || !this.signed) { this.active = true; this.endBy('logoff_not_kept'); return; }
      this.armIdle();
      this.expectList();
      return;
    }
    this.stopListWait();
    this.liveFlag = false;
    this.active = false;
    this.signed = null;
    this.stopIdle();
    // The ENGINE's session just ended, whatever state the door's own flags were in (it may have ended by itself earlier).
    this.endedAt = this.now();
  }

  /**
   * The post-logoff list: already cached (it arrived before the engine's leave ran), or awaited on the door channel for
   * listWaitMs; none in time ends the session (the door never sits on a dead session behind a stale list).
   */
  private expectList(): void {
    const conn = this.conn;
    this.stopListWait();
    if (conn?.session.atCharacterSelect) {
      const cached = conn.cachedCharacterList();
      if (cached) { this.applyList(cached); return; }
    }
    this.listTimer = setTimeout(() => {
      this.listTimer = null;
      if (this.liveFlag && this.conn?.owner === 'door') this.endBy('logoff_not_kept');
    }, this.opts.listWaitMs ?? LOGOFF_LIST_WAIT_MS);
  }

  private stopListWait(): void {
    if (this.listTimer !== null) { clearTimeout(this.listTimer); this.listTimer = null; }
  }

  /** The post-logoff list replaces the sign-in's: the door's select screen shows it (frontDoor then queues one summaries request on the live session for the levels and looks). */
  private applyList(bytes: Uint8Array): void {
    this.stopListWait();
    const s = this.signed;
    if (!s) return;
    let list;
    try { list = parseCharacterList(bytes); } catch (e) { console.error('[DreamWeave] the post-logoff character list did not parse', e); this.endBy('logoff_not_kept'); return; }
    const characters: CharacterSlot[] = list.characters.map((c) => ({ guid: c.id, name: c.name, deleted: c.deleteTime !== 0 }));
    s.info = { ...s.info, accountName: list.accountName, characters: characters.map((c) => ({ ...c })), slotCount: list.slotCount };
    this.armIdle();
    for (const fn of [...this.relistListeners]) { try { fn({ accountName: list.accountName, characters: characters.map((c) => ({ ...c })), slotCount: list.slotCount }); } catch (e) { console.error('[DreamWeave] a door relist listener threw', e); } }
  }

  /** The session is over, whoever ended it: flags cleared, the connection closed (CharacterLogOff + Disconnect). */
  private endSession(): void {
    this.stopListWait();
    const had = this.active || this.liveFlag;
    this.liveFlag = false;
    this.active = false;
    this.signed = null;
    this.stopIdle();
    if (!had) return;
    this.endedAt = this.now();
    try { this.view?.disconnect(); } catch (e) { console.error('[DreamWeave] ending the door session failed', e); }
  }

  /** The session ended without the door asking: close it, tell the door. */
  private endBy(cause: DoorEndCause, banner?: string | null): void {
    this.endSession();
    const end: DoorEnd = { cause, banner: banner !== undefined ? banner : this.bannerFor(cause) };
    for (const fn of [...this.endListeners]) { try { fn(end); } catch (e) { console.error('[DreamWeave] a door end listener threw', e); } }
  }

  private bannerFor(cause: DoorEndCause): string | null {
    switch (cause) {
      case 'connection_lost': return doorBannerText(connectionLostText());
      case 'account_ended': return TODO_COPY.accountInUse;
      case 'banned': return fill(TODO_COPY.signInFailed, { reason: TODO_COPY.reasons.banned });
      default: return null;
    }
  }

  /** The watcher: only a signed-in session is watched here (a sign-in or a create reports through its own core). */
  private onSessionEvent(e: ConnectionEvent): void {
    if (!this.liveFlag) return;
    if (e.type === 'characterList' && this.listTimer !== null) { if (e.data instanceof Uint8Array) this.applyList(e.data); return; }
    if (e.type === 'message') {
      const op = (e.data as { opcode?: number } | undefined)?.opcode;
      // An AccountBoot is a boot by an admin or by GDL; a second tab is the CharacterError below.
      if (op === GameMessageOpcode.AccountBoot) this.endBy('account_ended');
      else if (op === GameMessageOpcode.AccountBanned) this.endBy('banned');
    } else if (e.type === 'error') {
      // A real second-tab login: ACE boots this session with Terminate(AccountLoggedIn, CharacterError.Logon) [obs ACE
      // origin/master AuthenticationHandler.cs:216]; ClientConnection emits it past login with no retry, then a plain close.
      // Latest login wins, so the text says so (not a server drop, and nothing to log out of).
      if (e.characterError === CharacterError.Logon) this.endBy('account_ended', TODO_COPY.accountTakenElsewhere);
    } else if (e.type === 'disconnected') {
      if (!e.deliberate) this.endBy('connection_lost');
    } else if (e.type === 'serverTimeout') this.endBy('connection_lost');
  }

  private pageHidden(): void {
    if (!this.active || this.conn?.owner !== 'door') return;
    const wasLive = this.liveFlag;
    // As signOut(): queued work is dropped and the running core's result is discarded, so a page restored from the
    // back/forward cache shows no "connection lost" from a session that ended because the page was hidden.
    this.epoch++;
    this.endSession();
    this.abortCores();
    if (wasLive) for (const fn of [...this.endListeners]) { try { fn({ cause: 'page_hidden', banner: null }); } catch { /* the page is going away */ } }
  }

  // -- timing -----------------------------------------------------------------------------------------------------

  private now(): number { return this.opts.clock ? this.opts.clock.now() : Date.now(); }
  private sleep(ms: number): Promise<void> { return this.opts.clock ? this.opts.clock.sleep(ms) : new Promise<void>((r) => { setTimeout(r, ms); }); }

  /** A fresh login waits out ACE's termination window after this session's own last end. Never on a live session. */
  private async awaitRelease(): Promise<void> {
    let wait = this.endedAt + ACE_RELEASE_MS - this.now();
    if (wait > ACE_RELEASE_MS) { this.endedAt = this.now(); wait = ACE_RELEASE_MS; } // the clock stepped backwards: count from now
    if (wait > 0) await this.sleep(wait);
  }

  private async waitSummariesGap(): Promise<void> {
    const wait = this.lastSummariesAt + SUMMARIES_MIN_GAP_MS - this.now();
    if (wait > 0) await this.sleep(Math.min(wait, SUMMARIES_MIN_GAP_MS));
  }

  private armIdle(): void {
    this.stopIdle();
    if (!this.liveFlag) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // Only while the door owns the session (the engine owns it from Play to logout).
      if (this.liveFlag && this.conn?.owner === 'door') this.endBy('idle');
    }, this.idleCapMs);
  }

  private stopIdle(): void {
    if (this.idleTimer !== null) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }
}
