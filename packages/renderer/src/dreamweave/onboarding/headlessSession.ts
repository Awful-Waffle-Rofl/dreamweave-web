/**
 * DreamWeave onboarding (plan r2 step 8): create a character with no game files and no renderer.
 *
 * The session protocol of the front door's sign-in, create and re-list, over the relay WebSocket through webAC's own
 * ClientConnection: login with the credentials -> CharacterList -> (summaries) -> CharacterCreate -> its response.
 *
 * Two layers live here:
 *  - the CORES, signInOn / createOn / summariesOn: they drive a connection the caller owns and never connect or disconnect it
 *    themselves (signInOn issues the connect it is handed). The mounted door uses these, on the door's one session
 *    (frontdoor/doorSession.ts): one login serves sign-in, every create and every re-list, and the engine then enters the world on
 *    it (frontdoor/README.md, "One ACE session per sign-in");
 *  - the one-shot WRAPPERS, listCharactersHeadless and createCharacterHeadless: each builds its own connection, runs one core and
 *    disconnects, so every call is a session of its own (a refused name ends the session and the next attempt opens a new one).
 *    The mounted door calls neither. createCharacterHeadless is still the default `run` of the non-door creator (onboarding/submit.ts,
 *    creatorUi.ts) and of frontdoor/creator/create.ts when no DoorSession runner is given; listCharactersHeadless has no production
 *    caller left (onboarding/index.ts exports it) and is exercised by the tests (the golden and select-summaries ones).
 *
 * What ACE does on this path (origin/master, read for this step):
 *  - an unknown account name with a non-empty password is CREATED at login with that password, when Config.js
 *    Server.Accounts.AllowAutoAccountCreation and the account_creation_enabled setting are both on
 *    (AuthenticationHandler.DoLoginCore); otherwise the login is refused with AccountDoesntExist;
 *  - CharacterCreate is handled in AuthConnected (CharacterHandler.CharacterCreate), so no world entry is needed;
 *    its account string must equal the session's account name exactly, or ACE drops it without an answer, so the
 *    name the CharacterList carries is the one sent;
 *  - after the CharacterList ACE asks for the client's dat iterations (DDD_Interrogation). With DAT patching off,
 *    any mismatch TERMINATES the session (DDDHandler, DATsPatchingDisabled / DATsNewerThanServer). ClientConnection
 *    answers it from `datIterations`, so this session reports the pinned end-of-retail files' iterations
 *    (pins.ts DAT_ITERATIONS: the files the player is downloading) and waits for DDD_EndDDD before it creates,
 *    so a mismatch fails the attempt cleanly instead of racing the create.
 *
 * Rules for a caller that keeps the connection (the door): (1) calls on one connection must not overlap, one core at a time (never summariesOn
 * during createOn or signInOn: each subscribes its own listener and would answer the other's events); (2) sign in with
 * awaitDdd:true and pass dddEnded:true to createOn (the outcome does not distinguish DDD_EndDDD from the dddMs fallback);
 * (3) the cores only listen while running, so between calls nothing watches the connection: keep your own 'disconnected'
 * listener.
 */
import {
  BinaryReader, createConnection, parseCharacterList, GameMessageGroup, GameMessageOpcode, EOR_LOGIN_PROFILE,
  type ConnectionEvent, type ConnectionListener, type CharacterCreateResponseData,
} from '@ac/network';
import { CharacterError, characterErrorMessage } from '@ac/shared';
import { DAT_ITERATIONS } from '../files/pins.js';
import { PASSWORD_MISMATCH_BOOT_REASON } from '../../session/AccountBoot.js';
import {
  buildSummariesRequest, parseSummariesResponse, OPCODE_SUMMARIES_RESPONSE, type CharacterSummaries,
} from '../select/summaries.js';

/** What the headless session needs from a connection (ClientConnection satisfies it; tests pass a fake). */
export interface HeadlessConnection {
  datIterations: { portal: number; cell: number; language: number };
  on(listener: ConnectionListener): void;
  off(listener: ConnectionListener): void;
  connect(account: string, password: string): void;
  disconnect(): void;
  sendMessage(bytes: Uint8Array, queue?: GameMessageGroup): void;
}

export type FailureReason =
  | 'server_full' | 'no_new_accounts' | 'account_in_use' | 'banned' | 'refused' | 'credentials_refused' | 'no_slot' | 'too_many_sessions'
  | 'timeout' | 'connection_lost' | 'files_mismatch' | 'heritage_unavailable' | 'rejected' | 'database' | 'server_error';

export type CreateOutcome =
  | { kind: 'created'; name: string; guid: number; recovered: boolean }
  | { kind: 'name_in_use' }
  | { kind: 'name_banned' }
  | { kind: 'unreachable' }
  | { kind: 'failed'; reason: FailureReason; detail?: string };

export interface HeadlessTimeouts {
  /** From connect() to the CharacterList (covers ClientConnection's own login resends and a "two accounts" retry). */
  loginMs: number;
  /** From the CharacterList to DDD_EndDDD; past it the create is sent anyway (the server did not end the session). */
  dddMs: number;
  /** From the CharacterCreate to its response. */
  createMs: number;
  /**
   * After a "two accounts logged on" refusal with ClientConnection's own retry scheduled: how long the login
   * may keep retrying (its budget is 40 x 3 s, about 2 min) before the attempt ends as account_in_use.
   */
  loginRetryMs: number;
}
export const DEFAULT_TIMEOUTS: Readonly<HeadlessTimeouts> = Object.freeze({ loginMs: 30_000, dddMs: 8_000, createMs: 20_000, loginRetryMs: 130_000 });

export interface HeadlessCreateOptions {
  url: string;
  username: string;
  password: string;
  /** The character's name, as sent (used to recognise one an earlier, lost attempt already made). */
  characterName: string;
  /** The CharacterCreate bytes for the account name the CharacterList carries. */
  buildMessage(accountName: string): Uint8Array;
  makeConnection?: (url: string) => HeadlessConnection;
  timeouts?: Partial<HeadlessTimeouts>;
  /** Phase changes, for a progress line. */
  onPhase?(phase: 'connecting' | 'creating'): void;
}

/** CharacterGenerationVerificationResponse (ACE Network/Enum). */
/**
 * Whether an AccountBoot body (ACE GameMessageBootAccount: an optional String16L reason, absent when the reason is
 * null) carries ACE's wrong-password reason: AuthenticationHandler.cs on ACE origin/master,
 * `new GameMessageBootAccount(" because the password entered for this account was not correct")`, the same text
 * as webAC's PASSWORD_MISMATCH_BOOT_REASON. Compared exactly, ignoring surrounding whitespace.
 */
export function isPasswordMismatchBoot(payload: Uint8Array | undefined): boolean {
  if (!payload || payload.length < 2) return false;
  try {
    return new BinaryReader(payload).readString16().trim() === PASSWORD_MISMATCH_BOOT_REASON.trim();
  } catch {
    return false;
  }
}

export const CREATE_RESPONSE = { Ok: 1, Pending: 2, NameInUse: 3, NameBanned: 4, Corrupt: 5, DatabaseDown: 6, AdminPrivilegeDenied: 7 } as const;

function defaultConnection(url: string): HeadlessConnection {
  return createConnection(url, { loginProfile: EOR_LOGIN_PROFILE }) as unknown as HeadlessConnection;
}

/** What a login-phase 'error' event means: the session is over (`end`), or ClientConnection retries the login itself. */
export type LoginErrorVerdict =
  | { end: { kind: 'unreachable' } | { kind: 'failed'; reason: FailureReason; detail?: string } }
  | { retry: true };

/**
 * The one mapping from a ConnectionEvent of type 'error' to a verdict, shared by the create and the list-only
 * sessions: bridge refusals, ACE's CharacterError codes, and open failures. null = an error event this does not name.
 * "Cannot have two accounts logged on" is `retry` while ClientConnection has its own retry scheduled (ACE frees the
 * account ~2 s later) and account_in_use once it has not.
 */
export function loginErrorVerdict(e: ConnectionEvent): LoginErrorVerdict | null {
  const failed = (reason: FailureReason, detail?: string): LoginErrorVerdict => ({ end: { kind: 'failed', reason, ...(detail ? { detail } : {}) } });
  if (e.bridgeRefusal) {
    const r = e.bridgeRefusal;
    return failed(r === 'world_full' ? 'server_full' : r === 'new_account_cap' || r === 'new_account_unavailable' ? 'no_new_accounts' : 'too_many_sessions');
  }
  if (e.characterError !== undefined) {
    const code = e.characterError ?? 0;
    if (code === CharacterError.Logon && e.loginRetryScheduled) return { retry: true };
    if (code === CharacterError.Logon) return failed('account_in_use');
    if (code === CharacterError.LogonServerFull) return failed('server_full');
    if (code === CharacterError.AccountDoesntExist) return failed('no_new_accounts');
    return failed('refused', characterErrorMessage(code));
  }
  if (e.openFailed || e.openTimedOut || e.netErrorId === 'ID_NetError_CantSocket') return { end: { kind: 'unreachable' } };
  if (e.netErrorId === 'ID_ConnectionError_ClientTimedOutServer') return { end: { kind: 'unreachable' } };
  if (e.serverNetError) return failed('refused');
  return null;
}

/** The login-phase reason a 'message' event ends the session with (ban, or an AccountBoot at login), or null. */
export function loginMessageFailure(m: { opcode?: number; payload?: Uint8Array } | undefined): FailureReason | null {
  const op = m?.opcode;
  if (op === GameMessageOpcode.AccountBanned) return 'banned';
  if (op === GameMessageOpcode.AccountBoot) return isPasswordMismatchBoot(m?.payload) ? 'credentials_refused' : 'refused';
  return null;
}

function pinDatIterations(conn: HeadlessConnection): void {
  conn.datIterations = { portal: DAT_ITERATIONS.portal, cell: DAT_ITERATIONS.cell, language: DAT_ITERATIONS.local };
}

// -- create ---------------------------------------------------------------

/** What `createOn` needs to know about the sign-in it continues (the `listed` outcome of `signInOn`, plus whether DDD ended). */
/**
 * What `createOn` needs to know about the sign-in it continues. A long-lived caller (one that keeps the connection and
 * plays on it) must sign in with `signInOn({ awaitDdd: true })` and pass `dddEnded: true` here; without it createOn waits
 * `dddMs` for a DDD_EndDDD that already went by. The sign-in outcome does not say whether DDD_EndDDD arrived or the
 * `dddMs` fallback fired, so `dddEnded: true` after an awaitDdd sign-in means "ended or gave up waiting".
 */
export interface SignedIn {
  accountName: string;
  characters: CharacterSlot[];
  slotCount: number;
  /** True when the sign-in already saw DDD_EndDDD (signInOn with awaitDdd): the create goes at once instead of waiting `dddMs`. */
  dddEnded?: boolean;
}

export interface CreateOnOptions {
  /** The character's name, as sent (used to recognise one an earlier, lost attempt already made). */
  characterName: string;
  /** The CharacterCreate bytes for the account name the CharacterList carries. */
  buildMessage(accountName: string): Uint8Array;
  signedIn: SignedIn;
  timeouts?: Partial<Pick<HeadlessTimeouts, 'dddMs' | 'createMs'>>;
  onPhase?(phase: 'creating'): void;
}

interface CreateSessionParams {
  username: string;
  characterName: string;
  buildMessage(accountName: string): Uint8Array;
  t: HeadlessTimeouts;
  onPhase?(phase: 'connecting' | 'creating'): void;
  /** Whole-session mode (createCharacterHeadless): start at the login and call this to connect. Absent = continue `signedIn`. */
  connect?: () => void;
  signedIn?: SignedIn;
  /** Whole-session mode only: also end the session (disconnect) when it finishes. */
  disconnectOnFinish: boolean;
}

/**
 * The create state machine over an open connection. Subscribes, removes its listener and cancels its timer on every
 * outcome; calls `conn.disconnect()` only when `disconnectOnFinish` (the whole-session wrapper). Never rejects.
 */
function createSession(conn: HeadlessConnection, p: CreateSessionParams): Promise<CreateOutcome> {
  const { t, username, characterName } = p;
  pinDatIterations(conn);

  return new Promise<CreateOutcome>((resolve) => {
    let phase: 'login' | 'ddd' | 'creating' | 'done' = 'login';
    let opened = !!p.signedIn;
    let accountName = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = (ms: number, onFire: () => void): void => { if (timer) clearTimeout(timer); timer = setTimeout(onFire, ms); };

    const finish = (o: CreateOutcome): void => {
      if (phase === 'done') return;
      phase = 'done';
      if (timer) clearTimeout(timer);
      timer = null;
      conn.off(listener);
      // The whole-session wrapper ends the session here whatever happened: CharacterLogOff + Disconnect (ClientConnection.disconnect), then the socket closes.
      if (p.disconnectOnFinish) { try { conn.disconnect(); } catch { /* already gone */ } }
      resolve(o);
    };
    const fail = (reason: FailureReason, detail?: string): void => finish({ kind: 'failed', reason, ...(detail ? { detail } : {}) });

    const sendCreate = (): void => {
      if (phase !== 'ddd') return;
      phase = 'creating';
      p.onPhase?.('creating');
      let bytes: Uint8Array;
      try { bytes = p.buildMessage(accountName); } catch (e) { fail('rejected', e instanceof Error ? e.message : undefined); return; }
      try { conn.sendMessage(bytes, GameMessageGroup.UIQueue); } catch (e) { fail('server_error', e instanceof Error ? e.message : undefined); return; }
      arm(t.createMs, () => fail('timeout'));
    };

    const onList = (account: string, characters: Array<{ id: number; name: string; deleted: boolean }>, slotCount: number, dddEnded: boolean): void => {
      if (phase !== 'login') return;
      accountName = account && account.length > 0 ? account : username.toLowerCase();
      // An earlier attempt whose answer was lost (closed tab, dropped link) may already have made this character.
      const mine = characters.find((c) => c.name.toLowerCase() === characterName.toLowerCase() && !c.deleted);
      if (mine) { finish({ kind: 'created', name: mine.name, guid: mine.id, recovered: true }); return; }
      if (slotCount > 0 && characters.length >= slotCount) { fail('no_slot'); return; }
      phase = 'ddd';
      if (dddEnded) sendCreate();
      else arm(t.dddMs, sendCreate);
    };

    const onCharacterList = (payload: Uint8Array): void => {
      if (phase !== 'login') return;
      let list;
      try { list = parseCharacterList(payload); } catch { fail('server_error', 'unreadable character list'); return; }
      onList(list.accountName, list.characters.map((c) => ({ id: c.id, name: c.name, deleted: c.deleteTime !== 0 })), list.slotCount, false);
    };

    const onCreateResponse = (r: CharacterCreateResponseData): void => {
      if (phase !== 'creating') return;
      switch (r.responseCode) {
        case CREATE_RESPONSE.Ok: finish({ kind: 'created', name: r.characterName || characterName, guid: r.characterGuid ?? 0, recovered: false }); return;
        case CREATE_RESPONSE.NameInUse: finish({ kind: 'name_in_use' }); return;
        case CREATE_RESPONSE.NameBanned: finish({ kind: 'name_banned' }); return;
        case CREATE_RESPONSE.Pending: fail('heritage_unavailable'); return;
        case CREATE_RESPONSE.DatabaseDown: fail('database'); return;
        default: fail('rejected');
      }
    };

    const listener: ConnectionListener = (e) => {
      if (phase === 'done') return;
      switch (e.type) {
        case 'connected': opened = true; break;
        case 'error': {
          const v = loginErrorVerdict(e);
          if (!v) break;
          if ('retry' in v) arm(t.loginRetryMs, () => fail('account_in_use'));
          else finish(v.end);
          break;
        }
        case 'disconnected':
          // A dat mismatch is an AccountBoot (handled below, before the close), so a bare close is just a lost link.
          if (!opened || e.everOpened === false) finish({ kind: 'unreachable' });
          else fail('connection_lost');
          break;
        case 'serverTimeout': fail('timeout'); break;
        case 'characterList': onCharacterList(e.data as Uint8Array); break;
        case 'characterCreateResponse': onCreateResponse(e.data as CharacterCreateResponseData); break;
        case 'message': {
          const m = e.data as { opcode?: number; payload?: Uint8Array } | undefined;
          const op = m?.opcode;
          // At login: a ban, or an AccountBoot (credentials_refused only for ACE's wrong-password reason; any other
          // login boot, such as a wrong client version, stays `refused`): the shared loginMessageFailure.
          if (phase === 'login' && loginMessageFailure(m)) fail(loginMessageFailure(m)!);
          else if (op === GameMessageOpcode.AccountBanned) fail('banned');
          // While waiting on DDD: the dat iterations differ (DDDHandler).
          else if (op === GameMessageOpcode.AccountBoot) fail(phase === 'ddd' ? 'files_mismatch' : 'refused');
          else if (op === GameMessageOpcode.DDD_EndDDD && phase === 'ddd') sendCreate();
          break;
        }
        default: break;
      }
    };

    conn.on(listener);
    if (p.signedIn) {
      const s = p.signedIn;
      onList(s.accountName, s.characters.map((c) => ({ id: c.guid, name: c.name, deleted: c.deleted })), s.slotCount, !!s.dddEnded);
      return;
    }
    p.onPhase?.('connecting');
    arm(t.loginMs, () => fail('timeout'));
    try {
      p.connect?.();
    } catch {
      finish({ kind: 'unreachable' });
    }
  });
}

/**
 * Create a character on a connection that is already signed in (signInOn resolved `listed`). Never calls connect() or
 * disconnect(): the caller owns the connection. Subscribes on entry; every outcome removes that listener and cancels the
 * timer. Continues from the CharacterList the sign-in saw: recognises a character an earlier attempt already made
 * (`recovered`), refuses a full account (`no_slot`), waits for DDD_EndDDD up to `dddMs` unless `signedIn.dddEnded`, sends
 * the CharacterCreate and waits `createMs` for its response. Same outcomes as createCharacterHeadless. Never rejects.
 * One core call at a time per connection: do not overlap it with signInOn or summariesOn. The core does not watch the
 * connection between calls; a caller that keeps it open needs its own 'disconnected' watcher (see the module header).
 * A sendMessage that throws ends as failed/server_error.
 */
export function createOn(conn: HeadlessConnection, opts: CreateOnOptions): Promise<CreateOutcome> {
  const t: HeadlessTimeouts = { ...DEFAULT_TIMEOUTS, ...opts.timeouts };
  return createSession(conn, {
    username: '', characterName: opts.characterName, buildMessage: opts.buildMessage, t, onPhase: opts.onPhase,
    signedIn: opts.signedIn, disconnectOnFinish: false,
  });
}

/** Run one create attempt. Never rejects; always ends the session it opened. */
export function createCharacterHeadless(opts: HeadlessCreateOptions): Promise<CreateOutcome> {
  const t: HeadlessTimeouts = { ...DEFAULT_TIMEOUTS, ...opts.timeouts };
  let conn: HeadlessConnection;
  try {
    conn = (opts.makeConnection ?? defaultConnection)(opts.url);
  } catch {
    return Promise.resolve({ kind: 'unreachable' });
  }
  return createSession(conn, {
    username: opts.username, characterName: opts.characterName, buildMessage: opts.buildMessage, t, onPhase: opts.onPhase,
    connect: () => conn.connect(opts.username, opts.password), disconnectOnFinish: true,
  });
}

// -- list-only session (front door, step 1) ------------------------------

/** One character slot as the CharacterList carries it; `deleted` = marked for deletion (still counted, still on the list). */
export interface CharacterSlot { guid: number; name: string; deleted: boolean }

export type ListOutcome =
  | { kind: 'listed'; accountName: string; characters: CharacterSlot[]; slotCount: number; summaries?: CharacterSummaries | null }
  | { kind: 'unreachable' }
  | { kind: 'failed'; reason: FailureReason; detail?: string };

export interface HeadlessListOptions {
  url: string;
  username: string;
  password: string;
  makeConnection?: (url: string) => HeadlessConnection;
  timeouts?: Partial<Pick<HeadlessTimeouts, 'loginMs' | 'loginRetryMs'>> & { summariesMs?: number };
  /**
   * Also ask for the character summaries (character-summaries-v1) once the CharacterList is in, and wait up to
   * `summariesMs` (default SUMMARIES_WAIT_MS) for the answer. The outcome then carries `summaries`: the parsed answer, or
   * null when there was no reply (older server, rate limit), the server has the feature off, or the reply was malformed.
   * Without this flag the outcome has no `summaries` key. Nothing in the summaries step can fail the sign-in.
   */
  withSummaries?: boolean;
  onPhase?(phase: 'connecting'): void;
}

/** How long the list-only session waits for the summaries response after the CharacterList. */
export const SUMMARIES_WAIT_MS = 3000;

/** What a summaries-wait event means: the wait is over with this answer (`done`), or the event is not about it. */
function summariesVerdict(e: ConnectionEvent): { done: CharacterSummaries | null } | null {
  switch (e.type) {
    case 'message': {
      const m = e.data as { opcode?: number; payload?: Uint8Array } | undefined;
      if (m?.opcode === OPCODE_SUMMARIES_RESPONSE) {
        const r = parseSummariesResponse(m.payload);
        return { done: r.ok && r.summaries.enabled ? r.summaries : null };
      }
      // The sign-in already succeeded: whatever ends the session now just means "no summaries".
      return loginMessageFailure(m) ? { done: null } : null;
    }
    case 'disconnected': case 'serverTimeout': case 'error': return { done: null };
    default: return null;
  }
}

export interface SummariesOnOptions {
  /** How long to wait for the answer (default SUMMARIES_WAIT_MS). */
  summariesMs?: number;
}

/**
 * Ask for the character summaries on an open, signed-in connection and wait for the answer: the parsed summaries, or
 * null when there was none (no reply within `summariesMs`, the server has the feature off, the reply was malformed, the
 * request could not be sent, or the connection went away meanwhile). Never rejects. Never calls connect() or
 * disconnect(); subscribes on entry and removes its listener and cancels its timer before resolving, on every path.
 */
export function summariesOn(conn: HeadlessConnection, opts: SummariesOnOptions = {}): Promise<CharacterSummaries | null> {
  const summariesMs = opts.summariesMs ?? SUMMARIES_WAIT_MS;
  return new Promise<CharacterSummaries | null>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (s: CharacterSummaries | null): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      timer = null;
      conn.off(listener);
      resolve(s);
    };
    const listener: ConnectionListener = (e) => {
      if (done) return;
      const v = summariesVerdict(e);
      if (v) finish(v.done);
    };
    conn.on(listener);
    timer = setTimeout(() => finish(null), summariesMs);
    try { conn.sendMessage(buildSummariesRequest(), GameMessageGroup.UIQueue); } catch { finish(null); }
  });
}

export interface SignInOptions {
  /** The account name, as typed (a CharacterList without an account name falls back to its lowercase). */
  username: string;
  timeouts?: Partial<Pick<HeadlessTimeouts, 'loginMs' | 'loginRetryMs' | 'dddMs'>> & { summariesMs?: number };
  /** As HeadlessListOptions.withSummaries. */
  withSummaries?: boolean;
  /**
   * Also wait for DDD_EndDDD (up to `dddMs`, then give up waiting: the server did not end the session) before resolving
   * `listed`, so a dat-iteration mismatch (an AccountBoot after the list) surfaces as `files_mismatch` instead of racing
   * the caller's next send. Default false: resolve as soon as the list (and summaries) are in, as the list-only session does.
   */
  awaitDdd?: boolean;
  /**
   * Called after signInOn has subscribed and armed its login timer. Omit it and call `conn.connect(...)` yourself right
   * after signInOn returns: the subscription is made synchronously, so no event is missed. A throw ends as `unreachable`.
   */
  connect?: () => void;
  onPhase?(phase: 'connecting'): void;
}

/**
 * Sign in over a connection the caller owns: login (ClientConnection resends and the "two accounts" retry included) ->
 * CharacterList -> optional summaries -> optional DDD wait. The connection must not have been connected before this call
 * unless the caller connects it inside `opts.connect` (or right after this returns, see SignInOptions.connect); the
 * session never calls connect() on its own and NEVER calls disconnect(): on success the connection stays open for the
 * caller (to play on it, or to createOn / summariesOn). Every outcome removes the listener this added and cancels its
 * timers. Resolves the ListOutcome shape; never rejects. DAT iterations are pinned on the connection first (see header).
 */
export function signInOn(conn: HeadlessConnection, opts: SignInOptions): Promise<ListOutcome> {
  return signInSession(conn, opts, false);
}

/** signInOn's body; `disconnectOnFinish` (the list wrapper only) disconnects between removing the listener and resolving. */
function signInSession(conn: HeadlessConnection, opts: SignInOptions, disconnectOnFinish: boolean): Promise<ListOutcome> {
  const t = { loginMs: DEFAULT_TIMEOUTS.loginMs, loginRetryMs: DEFAULT_TIMEOUTS.loginRetryMs, dddMs: DEFAULT_TIMEOUTS.dddMs, summariesMs: SUMMARIES_WAIT_MS, ...opts.timeouts };
  pinDatIterations(conn);

  return new Promise<ListOutcome>((resolve) => {
    let done = false;
    let opened = false;
    let dddEnded = false;
    /** The listed outcome while the session waits (summaries, then DDD); null before the CharacterList. */
    let waiting: Extract<ListOutcome, { kind: 'listed' }> | null = null;
    let stage: 'summaries' | 'ddd' = 'summaries';
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = (ms: number, onFire: () => void): void => { if (timer) clearTimeout(timer); timer = setTimeout(onFire, ms); };
    const finish = (o: ListOutcome): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      timer = null;
      conn.off(listener);
      if (disconnectOnFinish) { try { conn.disconnect(); } catch { /* already gone */ } }
      resolve(o);
    };
    const fail = (reason: FailureReason, detail?: string): void => finish({ kind: 'failed', reason, ...(detail ? { detail } : {}) });

    /** The slots are in hand: past the summaries step, either wait for DDD or end. */
    const afterSummaries = (): void => {
      if (!waiting) return;
      if (opts.awaitDdd && !dddEnded) { stage = 'ddd'; arm(t.dddMs, () => finish(waiting!)); return; }
      finish(waiting);
    };
    /** End the summaries wait with the answer or the names-only fallback: the slots are already in hand, so nothing here fails. */
    const finishListed = (summaries: CharacterSummaries | null): void => {
      if (!waiting) return;
      if (opts.withSummaries) waiting = { ...waiting, summaries };
      afterSummaries();
    };

    /** Events that end a waiting (awaitDdd) sign-in as a failure; true when `e` was one. */
    const fatalWhileWaiting = (e: ConnectionEvent): boolean => {
      if (e.type === 'message') {
        const op = (e.data as { opcode?: number } | undefined)?.opcode;
        if (op === GameMessageOpcode.AccountBanned) { fail('banned'); return true; }
        if (op === GameMessageOpcode.AccountBoot) { fail('files_mismatch'); return true; }
        return false;
      }
      if (e.type === 'disconnected') { fail('connection_lost'); return true; }
      if (e.type === 'serverTimeout') { fail('timeout'); return true; }
      return false;
    };

    const listener: ConnectionListener = (e) => {
      if (done) return;
      if (waiting) {
        if (stage === 'summaries') {
          // With awaitDdd a dead connection must not be reported as listed: these end the sign-in as in the DDD wait.
          if (opts.awaitDdd && fatalWhileWaiting(e)) return;
          const v = summariesVerdict(e);
          if (v) finishListed(v.done);
          else if (e.type === 'message' && (e.data as { opcode?: number } | undefined)?.opcode === GameMessageOpcode.DDD_EndDDD) dddEnded = true;
        } else if (e.type === 'message' && (e.data as { opcode?: number } | undefined)?.opcode === GameMessageOpcode.DDD_EndDDD) finish(waiting);
        else fatalWhileWaiting(e);
        return;
      }
      switch (e.type) {
        case 'connected': opened = true; break;
        case 'error': {
          const v = loginErrorVerdict(e);
          if (!v) break;
          if ('retry' in v) arm(t.loginRetryMs, () => fail('account_in_use'));
          else finish(v.end);
          break;
        }
        case 'disconnected':
          if (!opened || e.everOpened === false) finish({ kind: 'unreachable' });
          else fail('connection_lost');
          break;
        case 'serverTimeout': fail('timeout'); break;
        case 'characterList': {
          let list;
          try { list = parseCharacterList(e.data as Uint8Array); } catch { fail('server_error', 'unreadable character list'); break; }
          const listed: Extract<ListOutcome, { kind: 'listed' }> = {
            kind: 'listed',
            accountName: list.accountName && list.accountName.length > 0 ? list.accountName : opts.username.toLowerCase(),
            characters: list.characters.map((c) => ({ guid: c.id, name: c.name, deleted: c.deleteTime !== 0 })),
            slotCount: list.slotCount,
          };
          if (!opts.withSummaries) {
            if (opts.awaitDdd && !dddEnded) { waiting = listed; afterSummaries(); } else finish(listed);
            break;
          }
          waiting = listed;
          arm(t.summariesMs, () => finishListed(null));
          try { conn.sendMessage(buildSummariesRequest(), GameMessageGroup.UIQueue); } catch { finishListed(null); }
          break;
        }
        case 'message': {
          const m = e.data as { opcode?: number; payload?: Uint8Array } | undefined;
          const reason = loginMessageFailure(m);
          if (reason) fail(reason);
          else if (m?.opcode === GameMessageOpcode.DDD_EndDDD) dddEnded = true;
          break;
        }
        default: break;
      }
    };

    conn.on(listener);
    opts.onPhase?.('connecting');
    arm(t.loginMs, () => fail('timeout'));
    try {
      opts.connect?.();
    } catch {
      finish({ kind: 'unreachable' });
    }
  });
}

/**
 * Login -> CharacterList -> clean disconnect. Nothing is created and the session never waits for DDD: ACE asks for
 * the dat iterations only after the CharacterList, and this session is gone by then (the iterations are still set,
 * so an interrogation that races the disconnect is answered with the pinned files' numbers). With `withSummaries` the
 * session stays up to SUMMARIES_WAIT_MS longer for the summaries answer, so a DDD interrogation can land in that window;
 * ClientConnection answers it from the same pinned iterations. Characters marked for
 * deletion stay on the list, flagged `deleted`. Never rejects; always ends the session it opened. An unknown account with a non-empty
 * password is created by ACE at this login (see the header comment), which is why a first login can list nothing.
 * A thin wrapper: makes the connection, connects it inside the sign-in core, and disconnects it (after removing the listener, before resolving).
 */
export function listCharactersHeadless(opts: HeadlessListOptions): Promise<ListOutcome> {
  let conn: HeadlessConnection;
  try {
    conn = (opts.makeConnection ?? defaultConnection)(opts.url);
  } catch {
    return Promise.resolve({ kind: 'unreachable' });
  }
  return signInSession(conn, {
    username: opts.username, timeouts: opts.timeouts, withSummaries: opts.withSummaries, onPhase: opts.onPhase,
    connect: () => conn.connect(opts.username, opts.password),
  }, true);
}
