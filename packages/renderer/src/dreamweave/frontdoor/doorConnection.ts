/**
 * DreamWeave front door, step S2: ONE session shared by the front door and the engine.
 *
 * Retail keeps a single session from login to the world. The door used to open throwaway sessions and the engine
 * logged in again on Play; that second login is what produced the Enter World failures. DoorConnection wraps the
 * page's one (Worker-hosted) connection so the door signs in on it, and on Play the engine ADOPTS the live session
 * instead of logging in again; logout hands it back to the door.
 *
 * S4 wires it: the door's DoorSession owns the one DoorConnection, handoff.ts hands it to main.ts (hookAdoptConnection), and
 * the engine's connect() adopts the live session on Play.
 *
 * WHO IS TALKING (the "sender" rule)
 * ----------------------------------
 * The wrapped connection has two views of the same object, and the view a caller holds is what identifies it:
 *  - the DoorConnection itself is the ENGINE view (it implements the engine's NetConnection interface, so it drops in
 *    wherever createNetConnection's result is used): `on`/`off` are the engine listener channel;
 *  - `door()` returns the DOOR view (shaped like headlessSession's HeadlessConnection, plus a few extras):
 *    `on`/`off` there are the door listener channel (`onDoor`/`offDoor` on the DoorConnection are the same channel).
 * Inner events go only to the current owner's channel. Calls that speak on the wire or end the session (sendMessage,
 * sendCharacterLogOff, sendBridgeText, requestRoutinesGrant, handover, connect, disconnect) are honoured only from
 * the view that currently owns the session; from the other view they are dropped with a console.warn. Pure
 * configuration and reads (datIterations, loginProfile, setUrl, getLinkStatus, ...) are never gated: the engine sets
 * its dat iterations and URL before it connects, while the door still owns the session.
 *
 * ADOPTION
 * --------
 * The door's login leaves a login-event cache (see REPLAY_EVENT_ORDER). When the engine calls connect() and the session
 * is live, past login, for the same account (and password), and sitting at character select, nothing is sent: the
 * cached events are replayed to the engine channel on a macrotask, so the engine sees the login it would have had.
 * Anything else forwards connect to the wrapped connection (a fresh login).
 *
 * NOT replayed: `charSelectNews` (the 1999 era's character-select news; an adoption needs the end-of-retail login profile, which
 * never emits it). The DDD interrogation answer used the dat iterations the door held at login (the pinned ones, pins.ts
 * DAT_ITERATIONS): the files flow only lets files with exactly those iterations through (localImport.ts, storedVersion.ts), so the
 * engine's own totalIterations equal them.
 *
 * WHAT MAKES TWO LOGINS "THE SAME" (canAdopt)
 *  - the account and password as they go on the wire (loginWireCredentials, under the engine's CURRENT profile) equal the
 *    wire form the session logged in with;
 *  - the login profile's wire shape (clientVersion, authStyle, protocol) equals the one the session logged in with (recorded at
 *    forwardConnect): a session opened as one era's client is never handed to another;
 *  - the bridge URL is the same world: compared WITHOUT the `trace` query parameter. The engine tags its URL with the page's
 *    trace id (PreworldReporter.tagUrl) and the door, which runs before that reporter exists, does not; the tag is telemetry
 *    only, it never selects a world.
 *
 * INVARIANTS (S4)
 *  - A leave still delivers the engine its own 'disconnected': releaseToDoor hands the session over at once, so on keep:false the
 *    connection's real (late) deliberate 'disconnected' goes to the DOOR channel; the engine gets ONE synthetic deliberate
 *    'disconnected' instead (main.ts's end-of-session cleanup hangs on it). keep:true delivers the same one (S5): the ENGINE's
 *    session is over either way (its gate, liveness and indicator cleanup run), while the socket stays up: the synthetic event
 *    touches nothing of the wrapped connection.
 *  - After a keep:true release (a logoff) the session sits at character select again: ACE sends CharacterLogOff, CharacterList,
 *    ServerName and the list/name go to the DOOR channel and replace the cache whichever side owns the session when they arrive
 *    (onInner caches before it routes), so the next adoption replays the post-logoff list.
 *  - The engine's own connect() on a live session it must replace waits out the ACE release window before the new login
 *    (constructor opts.releaseMs); a resume after a real drop does not (nothing is live then).
 */
import {
  BinaryWriter, GameMessageOpcode, loginWireCredentials, parseCharacterList, encodeWindows1252, type CharacterListData, type CharacterCreateResponseData, type ConnectionEvent, type ConnectionListener,
  type GameMessageGroup, type LoginProfile, type NetConnection,
} from '@ac/network';

/** Who the session belongs to right now. */
export type DoorOwner = 'door' | 'engine';

/**
 * The events the engine is replayed on adoption, IN THIS ORDER (and ONLY these). Defined here and nowhere else:
 * later steps (the engine hand-off) rely on this exact set and order.
 *  - connected, serverReached, timeSync, handshakeComplete: the socket and handshake the engine would have seen first
 *    (timeSync is the last server game clock the session received: main.ts syncs the sky's day/night to it, and the sky's clock only
 *    moves forward, so an older value is harmless and ACE's next sync, every ~20 s, corrects it);
 *  - characterList: the payload is the RAW 0xF658 body (opcode already consumed), the same bytes ClientConnection
 *    emits, rebuilt with encodeCharacterList when a create patched the list;
 *  - serverName: the last one the session received (omitted from the replay when none arrived).
 */
export const REPLAY_EVENT_ORDER = ['connected', 'serverReached', 'timeSync', 'handshakeComplete', 'characterList', 'serverName'] as const;
export type ReplayEventType = (typeof REPLAY_EVENT_ORDER)[number];

/** The login profile's fields that change what goes on the wire (everything but the password case, which loginWireCredentials covers). */
function profileWireShape(p: Readonly<LoginProfile> | null | undefined): string {
  return JSON.stringify([p?.clientVersion ?? null, p?.authStyle ?? null, p?.protocol ?? 'eor']);
}

/** A bridge URL without its `trace` query parameter (the page's telemetry tag, PreworldReporter.tagUrl); unparseable text as it is. */
export function urlWithoutTrace(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.delete('trace');
    return u.toString();
  } catch { return url; }
}

/** CharacterCreateResponse ok code (CG_VERIFICATION_RESPONSE; headlessSession CREATE_RESPONSE.Ok). */
const CREATE_OK = 1;

/**
 * Write a CharacterList (0xF658) payload, the exact inverse of parseCharacterList: u32 0, u32 count, count x
 * (u32 id, String16L name, u32 deleteTime), u32 0, u32 slotCount, String16L accountName, u32 useTurbineChat,
 * u32 hasThroneOfDestiny. This is ACE's GameMessageCharacterList layout (the opcode is not part of the payload).
 *
 * The strings use the reader's own Windows-1252 + pad-to-4 String16L form, independent of the page's
 * setString16Wire mode: that mode only changes how CLIENT-to-server strings with characters above 0x7f are written,
 * and this payload models a SERVER-to-client message.
 */
export function encodeCharacterList(list: CharacterListData): Uint8Array {
  const w = new BinaryWriter(64 + list.characters.length * 32);
  const string16 = (s: string): void => {
    const bytes = encodeWindows1252(s);
    w.writeUInt16(bytes.length);
    w.writeBytes(bytes);
    const rem = (2 + bytes.length) % 4;
    if (rem !== 0) w.writeBytes(new Uint8Array(4 - rem));
  };
  w.writeUInt32(0);
  w.writeUInt32(list.characters.length);
  for (const c of list.characters) {
    w.writeUInt32(c.id);
    string16(c.name);
    w.writeUInt32(c.deleteTime);
  }
  w.writeUInt32(0);
  w.writeUInt32(list.slotCount);
  string16(list.accountName);
  w.writeUInt32(list.useTurbineChat ? 1 : 0);
  w.writeUInt32(list.hasThroneOfDestiny ? 1 : 0);
  return w.toBuffer();
}

/** The door's view of the shared connection: HeadlessConnection-shaped (headlessSession.ts), plus what the door also needs. */
export interface DoorView {
  datIterations: { portal: number; cell: number; language: number };
  readonly isConnected: boolean;
  on(listener: ConnectionListener): void;
  off(listener: ConnectionListener): void;
  connect(account: string, password: string): void;
  disconnect(): void;
  sendMessage(bytes: Uint8Array, queue?: GameMessageGroup): void;
  sendCharacterLogOff(): void;
}

/** What DoorConnection knows about the session (a copy; for later steps and tests). */
export interface DoorSessionState {
  /** The wrapped connection has connected and has not been disconnected or lost since. */
  live: boolean;
  /** A CharacterList has arrived on this session (the login fully succeeded). */
  pastLogin: boolean;
  /** Sitting at character select: true after a CharacterList, false after an EnterWorld / LogOff is sent or the world is entered. */
  atCharacterSelect: boolean;
  /** The account the session logged in with, as typed; null before any connect. */
  account: string | null;
}

interface LoginCache {
  connected?: ConnectionEvent;
  serverReached?: ConnectionEvent;
  timeSync?: ConnectionEvent;
  handshakeComplete?: ConnectionEvent;
  /** The raw CharacterList payload (never handed out: replays get copies). */
  characterList?: Uint8Array;
  serverName?: ConnectionEvent;
}

const OPCODES_LEAVING_SELECT: ReadonlySet<number> = new Set([
  GameMessageOpcode.CharacterEnterWorldRequest, GameMessageOpcode.CharacterEnterWorld, GameMessageOpcode.CharacterLogOff,
]);

function fire(listeners: readonly ConnectionListener[], event: ConnectionEvent): void {
  for (const l of listeners.slice()) {
    try { l(event); } catch (err) { console.error(`[DoorConnection] listener error for ${event.type}:`, err); }
  }
}

export class DoorConnection implements NetConnection {
  private readonly inner: NetConnection;
  private owner_: DoorOwner = 'door';
  private engineListeners: ConnectionListener[] = [];
  private doorListeners: ConnectionListener[] = [];
  private cache: LoginCache = {};
  private live = false;
  private pastLogin = false;
  private atSelect = false;
  private account: string | null = null;
  /** The wire-form (loginWireCredentials) account and password the session logged in with. */
  private wire: { account: string; password: string } | null = null;
  /** A replay is scheduled: live inner events for the engine wait behind it so the engine sees the login first. */
  private replayTimer: ReturnType<typeof setTimeout> | null = null;
  private held: ConnectionEvent[] = [];
  /** The bridge URL the session was started on: an adoption must be for the same world. */
  private sessionUrl: string | null = null;
  /** The login profile the session actually logged in with (a copy, taken at forwardConnect). */
  private sessionProfile: LoginProfile | null = null;
  /**
   * A forwarded connect() is under way and its socket has not reported 'connected' yet. A 'disconnected' that says its socket HAD
   * opened (everOpened) can only be an older socket's late report in this window (the new one has not opened), so it is dropped:
   * main.ts would read it as a drop of the login that is just starting.
   */
  private awaitingConnected = false;
  private disposed = false;
  private releaseListeners: Array<(o: { keep: boolean }) => void> = [];
  /** The engine connect()ed and has not been told the session ended yet (a real or the synthetic 'disconnected'). */
  private engineOpen = false;
  /** The synthetic 'disconnected' a keep:false release owes the engine (see releaseToDoor). */
  private endTimer: ReturnType<typeof setTimeout> | null = null;
  /** A forwarded login waiting out the release window after the live session it replaces was ended. */
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  /** How long a forwarded login waits after ending a live session (0 = none). */
  private readonly releaseMs: number;
  private readonly doorView: DoorView;
  private readonly innerListener: ConnectionListener = (e) => this.onInner(e);
  /** The profile the door logs in with: set on the connection before each of the DOOR's connects (the engine sets its own before its connects). */
  private readonly doorProfile: LoginProfile | null;

  constructor(inner: NetConnection, opts: { doorProfile?: LoginProfile; releaseMs?: number } = {}) {
    this.inner = inner;
    this.doorProfile = opts.doorProfile ?? null;
    this.releaseMs = Math.max(0, opts.releaseMs ?? 0);
    inner.on(this.innerListener);
    const self = this;
    this.doorView = {
      get datIterations() { return self.inner.datIterations; },
      set datIterations(v) { self.inner.datIterations = v; },
      get isConnected() { return self.inner.isConnected; },
      on: (l) => this.onDoor(l),
      off: (l) => this.offDoor(l),
      connect: (a, p) => {
        if (!this.allow('door', 'connect')) return;
        // The engine may have set its own profile on the shared connection since the door's last login.
        if (this.doorProfile) this.inner.loginProfile = { ...this.doorProfile };
        this.forwardConnect(a, p);
      },
      disconnect: () => { if (this.allow('door', 'disconnect')) this.teardown(); },
      sendMessage: (b, q) => { if (this.allow('door', 'sendMessage')) this.sendThrough(b, q); },
      sendCharacterLogOff: () => { if (this.allow('door', 'sendCharacterLogOff')) this.logOffThrough(); },
    };
  }

  // -- ownership --------------------------------------------------------------------------------------------------

  get owner(): DoorOwner { return this.owner_; }

  /** The door's view of the shared connection (see the module comment). */
  door(): DoorView { return this.doorView; }

  /** A copy of what is known about the session. */
  get session(): DoorSessionState {
    return { live: this.live, pastLogin: this.pastLogin, atCharacterSelect: this.atSelect, account: this.account };
  }

  /**
   * Whether engine connect(account, password) would adopt the session instead of logging in again: not disposed, live, past login,
   * at character select, a cached CharacterList, the same login profile wire shape the session logged in with, the same account
   * (compared as it goes on the wire, retailLowercase, which is how ACE sees it) and password under the profile the engine would
   * log in with now, and the same bridge URL (the world; `trace` ignored, see the module comment).
   */
  canAdopt(account: string, password: string): boolean {
    if (this.disposed || !this.live || !this.pastLogin || !this.atSelect || !this.cache.characterList || !this.wire || !this.sessionProfile) return false;
    if (this.sessionUrl === null || urlWithoutTrace(this.inner.bridgeUrl) !== urlWithoutTrace(this.sessionUrl)) return false;
    if (profileWireShape(this.inner.loginProfile) !== profileWireShape(this.sessionProfile)) return false;
    const w = loginWireCredentials(account, password, this.inner.loginProfile);
    return w.account === this.wire.account && w.password === this.wire.password;
  }

  /**
   * Hand the session back to the door (logout, or a failed hand-off). keep=true leaves the session up, so the
   * CharacterList the server sends after a logoff reaches the door channel; keep=false also disconnects it. Either way the engine
   * is told its session is over (the synthetic 'disconnected', see INVARIANTS).
   */
  releaseToDoor(opts: { keep: boolean }): void {
    // The engine's session ends here for the engine: the inner's own deliberate 'disconnected' arrives later and, with the owner
    // flipped, goes to the door. The engine is owed exactly one, so it gets a synthetic one (macrotask: after the leave finishes).
    const owesEnd = this.owner_ === 'engine' && this.engineOpen;
    this.engineOpen = false;
    this.owner_ = 'door';
    this.cancelReplay();
    this.cancelEnd();
    this.cancelConnect();
    if (owesEnd) {
      this.endTimer = setTimeout(() => {
        this.endTimer = null;
        fire(this.engineListeners, { type: 'disconnected', everOpened: true, deliberate: true, endCause: 'local' });
      }, 0);
    }
    // Told first (synchronously): the door's session object learns the session ended before anything of the door runs again.
    for (const fn of this.releaseListeners.slice()) { try { fn(opts); } catch (err) { console.error('[DoorConnection] release listener error:', err); } }
    // What was held back for the engine now belongs to the door.
    const held = this.held;
    this.held = [];
    for (const e of held) fire(this.doorListeners, e);
    if (!opts.keep) this.teardown();
  }

  /** The CharacterList the session last received (the raw 0xF658 body, as replayed), or null. A copy. */
  cachedCharacterList(): Uint8Array | null { return this.cache.characterList ? this.cache.characterList.slice() : null; }

  /** The session was handed back to the door (releaseToDoor): the door's session object keeps its own flags in step. Returns an unsubscribe. */
  onRelease(fn: (o: { keep: boolean }) => void): () => void {
    this.releaseListeners.push(fn);
    return () => { this.releaseListeners = this.releaseListeners.filter((l) => l !== fn); };
  }

  /** Detach from the wrapped connection (the constructor's listener) and drop any pending replay. The session itself is left as it is; nothing is adopted after this. */
  dispose(): void {
    this.disposed = true;
    this.cancelConnect();
    this.releaseListeners = [];
    this.inner.off(this.innerListener);
    this.cancelReplay();
    this.held = [];
  }

  // -- listener channels ------------------------------------------------------------------------------------------

  /** Engine channel. */
  on(listener: ConnectionListener): void { this.engineListeners.push(listener); }
  off(listener: ConnectionListener): void { this.engineListeners = this.engineListeners.filter((l) => l !== listener); }
  /** Door channel. */
  onDoor(listener: ConnectionListener): void { this.doorListeners.push(listener); }
  offDoor(listener: ConnectionListener): void { this.doorListeners = this.doorListeners.filter((l) => l !== listener); }

  // -- engine-view calls ------------------------------------------------------------------------------------------

  /**
   * The engine's login. Takes ownership; adopts the door's session when canAdopt, else forwards a fresh login.
   */
  connect(account: string, password: string, opts?: { keepRetryBudget?: boolean }): void {
    this.owner_ = 'engine';
    this.engineOpen = true;
    this.cancelEnd(); // a leave's synthetic end must not land on the login that starts now
    this.cancelReplay();
    this.held = []; // a replay starts from a fresh snapshot; what an earlier, cancelled one held belongs to that window
    if (!this.canAdopt(account, password)) { this.forwardConnect(account, password, opts); return; }
    const replay = this.snapshotReplay();
    this.replayTimer = setTimeout(() => {
      this.replayTimer = null;
      for (const e of replay) fire(this.engineListeners, e);
      const held = this.held;
      this.held = [];
      for (const e of held) fire(this.engineListeners, e);
    }, 0);
  }

  disconnect(): void { if (this.allow('engine', 'disconnect')) this.teardown(); }
  sendMessage(messageBytes: Uint8Array, queue?: GameMessageGroup): void { if (this.allow('engine', 'sendMessage')) this.sendThrough(messageBytes, queue); }
  sendCharacterLogOff(): void { if (this.allow('engine', 'sendCharacterLogOff')) this.logOffThrough(); }
  requestRoutinesGrant(): void { if (this.allow('engine', 'requestRoutinesGrant')) this.inner.requestRoutinesGrant(); }
  sendBridgeText(text: string): void { if (this.allow('engine', 'sendBridgeText')) this.inner.sendBridgeText(text); }
  handover(): void { if (this.allow('engine', 'handover')) this.inner.handover(); }

  // -- ungated: configuration and reads ---------------------------------------------------------------------------

  get datIterations(): NetConnection['datIterations'] { return this.inner.datIterations; }
  set datIterations(v: NetConnection['datIterations']) { this.inner.datIterations = v; }
  get loginProfile(): NetConnection['loginProfile'] { return this.inner.loginProfile; }
  set loginProfile(v: NetConnection['loginProfile']) { this.inner.loginProfile = v; }
  get isConnected(): boolean { return this.inner.isConnected; }
  get bridgeUrl(): string { return this.inner.bridgeUrl; }
  setUrl(url: string): void { this.inner.setUrl(url); }
  checkHealth(): ReturnType<NetConnection['checkHealth']> { return this.inner.checkHealth(); }
  getLinkStatus(now?: number): ReturnType<NetConnection['getLinkStatus']> { return this.inner.getLinkStatus(now); }
  getPacketLossPercentage(): number { return this.inner.getPacketLossPercentage(); }
  getDiagnostics(now?: number): ReturnType<NetConnection['getDiagnostics']> { return this.inner.getDiagnostics(now); }

  // -- internals --------------------------------------------------------------------------------------------------

  private allow(role: DoorOwner, what: string): boolean {
    if (this.owner_ === role) return true;
    console.warn(`[DoorConnection] ${what} from the ${role} view dropped: the ${this.owner_} owns the session`);
    return false;
  }

  /** Start a fresh login on the wrapped connection (the cache belongs to the old session). */
  private forwardConnect(account: string, password: string, opts?: { keepRetryBudget?: boolean }): void {
    this.cancelConnect(); // a login still waiting out an earlier release window is replaced by this one
    // A session still up is ended properly first (CharacterLogOff + Disconnect), so ACE frees it instead of answering
    // this login with "account already logged on". Not on a first connect: nothing is live.
    const wasLive = this.live;
    const wasPastLogin = this.pastLogin; // a refused or timed-out login leaves `live` set but never reached character select: ACE holds nothing to release
    this.clearSession();
    if (wasLive) this.inner.disconnect();
    this.sessionUrl = this.inner.bridgeUrl;
    this.sessionProfile = { ...this.inner.loginProfile };
    this.account = account;
    this.wire = loginWireCredentials(account, password, this.sessionProfile);
    this.awaitingConnected = true;
    // opts (the engine's keepRetryBudget) go through: a resume attempt shares one stale-session retry budget.
    const go = (): void => { if (opts) this.inner.connect(account, password, opts); else this.inner.connect(account, password); };
    // A live session just ended: ACE frees it ~2 s later and answers a login inside that window with "already logged on".
    if (wasLive && wasPastLogin && this.releaseMs > 0) this.connectTimer = setTimeout(() => { this.connectTimer = null; go(); }, this.releaseMs);
    else go();
  }

  /**
   * End the session now. The wrapped connection reports its own disconnect() later, when the socket's close arrives
   * ('disconnected' with deliberate: true, ClientConnection.handleSocketEnded); that late event clears the (already
   * clear) session again and goes to whoever owns the session then.
   */
  private teardown(): void {
    this.cancelReplay();
    this.cancelConnect();
    this.held = [];
    this.clearSession();
    this.inner.disconnect();
  }

  private clearSession(): void {
    this.cache = {};
    this.held = [];
    this.live = false;
    this.pastLogin = false;
    this.atSelect = false;
  }

  private sendThrough(bytes: Uint8Array, queue?: GameMessageGroup): void {
    if (bytes.length >= 4 && OPCODES_LEAVING_SELECT.has(new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(0, true))) this.atSelect = false;
    this.inner.sendMessage(bytes, queue);
  }

  private logOffThrough(): void {
    this.atSelect = false;
    this.inner.sendCharacterLogOff();
  }

  private cancelEnd(): void {
    if (this.endTimer !== null) { clearTimeout(this.endTimer); this.endTimer = null; }
  }

  private cancelConnect(): void {
    if (this.connectTimer !== null) { clearTimeout(this.connectTimer); this.connectTimer = null; }
  }

  private cancelReplay(): void {
    if (this.replayTimer !== null) { clearTimeout(this.replayTimer); this.replayTimer = null; }
  }

  private snapshotReplay(): ConnectionEvent[] {
    const out: ConnectionEvent[] = [];
    for (const type of REPLAY_EVENT_ORDER) {
      if (type === 'characterList') {
        if (this.cache.characterList) out.push({ type, data: this.cache.characterList.slice() });
      } else {
        const e = this.cache[type];
        if (e) out.push({ ...e });
      }
    }
    return out;
  }

  /** Track the session from an inner event, then give it to the owner's channel. */
  private onInner(e: ConnectionEvent): void {
    switch (e.type) {
      case 'connected':
        this.awaitingConnected = false;
        // A new socket (a first open, or the connection's own login retry): everything cached belongs to the old one.
        this.cache = { connected: { ...e } };
        this.live = true; this.pastLogin = false; this.atSelect = false;
        break;
      case 'serverReached': this.cache.serverReached = { ...e }; break;
      case 'timeSync': this.cache.timeSync = { ...e }; break;
      case 'handshakeComplete': this.cache.handshakeComplete = { ...e }; break;
      case 'serverName': this.cache.serverName = { ...e }; break;
      case 'characterList':
        if (e.data instanceof Uint8Array) this.cache.characterList = e.data.slice();
        this.pastLogin = true; this.atSelect = true;
        break;
      case 'characterCreateResponse': this.patchListForCreate(e.data as CharacterCreateResponseData | undefined); break;
      case 'enterWorldReady':
      case 'playerCreate':
        this.atSelect = false;
        break;
      case 'disconnected':
        // An older socket's late report between a forwarded connect() and the new socket's 'connected' (see awaitingConnected).
        if (this.awaitingConnected && e.everOpened === true) return;
        this.awaitingConnected = false;
        // Mid-replay: the session is gone, so the login the replay would show is stale. Cancel it; the owner gets
        // only the disconnect.
        this.cancelReplay();
        this.clearSession();
        break;
      default: break;
    }
    if (this.owner_ === 'door') { fire(this.doorListeners, e); return; }
    if (this.replayTimer !== null) { this.held.push(e); return; }
    if (e.type === 'disconnected') this.engineOpen = false; // the engine has been told: a later leave owes it nothing
    fire(this.engineListeners, e);
  }

  /** ACE sends no new CharacterList after a create (CharacterHandler.cs:174-176): add the new character to the cached one. */
  private patchListForCreate(r: CharacterCreateResponseData | undefined): void {
    if (!r || r.responseCode !== CREATE_OK || r.characterGuid === undefined || !this.cache.characterList) return;
    let list: CharacterListData;
    try { list = parseCharacterList(this.cache.characterList); } catch { return; }
    if (list.characters.some((c) => c.id === r.characterGuid)) return;
    list.characters.push({ id: r.characterGuid, name: r.characterName ?? '', deleteTime: 0 });
    this.cache.characterList = encodeCharacterList(list);
  }
}
