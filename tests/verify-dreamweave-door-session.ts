/**
 * DreamWeave front door, step S3: DoorSession (frontdoor/doorSession.ts) and the door's use of it.
 *
 * Two layers. DoorSession alone, over a fake wrapped connection that answers the way ACE does (login script, summaries
 * with ACE's 2 s drop rule, CharacterCreate responses), under fake timers. Then the real wiring (mountFrontDoor, the
 * select / creator screens, the hand-off controller) over the same fake, so the invariants hold for what the player does:
 * Continue, creator, create, back, refresh and sign out are ONE inner connect; Play (S4) leaves the session up and the engine's
 * connect() adopts it (no second login, no release wait), while a session that is NOT live still waits the ACE release wait
 * and logs in fresh on the same connection object; a session that ends at the door is a banner and never a login.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BinaryWriter, EOR_LOGIN_PROFILE, GameMessageOpcode, type ConnectionEvent, type ConnectionListener, type NetConnection,
} from '@ac/network';
import { CharacterError } from '@ac/shared';
import { loadDomWindow } from './_harness/dom.js';

const created = vi.hoisted(() => ({ n: 0 }));
vi.mock('../packages/renderer/src/dreamweave/frontdoor/doorSession.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../packages/renderer/src/dreamweave/frontdoor/doorSession.js')>();
  class Counted extends m.DoorSession {
    constructor(...a: ConstructorParameters<typeof m.DoorSession>) { super(...a); created.n++; }
  }
  return { ...m, DoorSession: Counted };
});

import {
  DOOR_IDLE_CAP_MS, DoorSession, LOGOFF_LIST_WAIT_MS, SUMMARIES_MIN_GAP_MS, type DoorEnd, type DoorSessionOptions,
} from '../packages/renderer/src/dreamweave/frontdoor/doorSession.js';
import type { DoorConnection } from '../packages/renderer/src/dreamweave/frontdoor/doorConnection.js';
import { DAT_ITERATIONS } from '../packages/renderer/src/dreamweave/files/pins.js';
import { PASSWORD_MISMATCH_BOOT_REASON } from '../packages/renderer/src/session/AccountBoot.js';
import { connectionLostText } from '../packages/renderer/src/ui/ConnectionNotices.js';
import { CREATE_RESPONSE, type HeadlessCreateOptions, type HeadlessListOptions } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import {
  ACE_RELEASE_MS, ENTER_TIMEOUT_MS, FrontDoorHandoff, doorBannerText, hookAdoptConnection, hookLeaveEnd,
} from '../packages/renderer/src/dreamweave/frontdoor/handoff.js';
import { PreworldReporter } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import { LoginCaseFallback, passwordCaseFor } from '../packages/renderer/src/session/LoginCredentialCase.js';
import { EOR_ERA_ID, eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { dreamweaveWorld } from '../packages/renderer/src/dreamweave/world.js';
import { parseCharacterList } from '@ac/network';
import { OPCODE_SUMMARIES_REQUEST, OPCODE_SUMMARIES_RESPONSE } from '../packages/renderer/src/dreamweave/select/summaries.js';
import { TODO_COPY, fill } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { createOnDoorSession, mountFrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/index.js';
import { dreamweaveBootGate } from '../packages/renderer/src/dreamweave/files/bootEntry.js';
import { startCreator } from '../packages/renderer/src/dreamweave/onboarding/creatorState.js';
import { parseCatalog } from '../packages/renderer/src/dreamweave/onboarding/catalog.js';
import { defaultRandomSource } from '../packages/renderer/src/ui/ChargenRandomize.js';
import { resetReturnWiring } from '../packages/renderer/src/dreamweave/return/wiring.js';
import { resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import type { FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { readFileSync } from 'node:fs';
import { DAT_FILE_NAMES, DAT_PINS, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import { emptyState, type DatFileStateV1, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { memoryBackend, setAccountBackend } from '../packages/renderer/src/dreamweave/onboarding/accountStore.js';
import { resolve } from 'node:path';

afterEach(() => { vi.restoreAllMocks(); resetReturnWiring(); resetEdition(); setAccountBackend(null); });

// -- fixtures -----------------------------------------------------------------------------------------------------

const URL = 'wss://relay.test/relay';

function charListBytes(chars: Array<{ id: number; name: string }>, account: string, slots = 11): Uint8Array {
  const w = new BinaryWriter(256);
  w.writeUInt32(0); w.writeUInt32(chars.length);
  for (const c of chars) { w.writeUInt32(c.id); w.writeString16(c.name); w.writeUInt32(0); }
  w.writeUInt32(0); w.writeUInt32(slots); w.writeString16(account); w.writeUInt32(1); w.writeUInt32(1);
  return w.toBuffer();
}
const msg = (opcode: number, payload: Uint8Array = new Uint8Array(0)): ConnectionEvent => ({ type: 'message', data: { type: 'direct', opcode, payload } });
const bootBody = (reason: string): Uint8Array => { const w = new BinaryWriter(256); w.writeString16(reason); return w.toBuffer(); };
const summariesPayload = (): Uint8Array => {
  const body = new TextEncoder().encode(JSON.stringify({ v: 1, enabled: true, characters: [] }));
  const b = new Uint8Array(8 + body.length);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 1, true); dv.setUint32(4, body.length, true); b.set(body, 8);
  return b;
};
const enterWorldPacket = (): Uint8Array => { const w = new BinaryWriter(8); w.writeUInt32(GameMessageOpcode.CharacterEnterWorldRequest); w.writeUInt32(1342177281); return w.toBuffer(); };
const createMessage = (account: string): Uint8Array => { const w = new BinaryWriter(64); w.writeUInt32(GameMessageOpcode.CharacterCreate); w.writeString16(account); return w.toBuffer(); };

interface InnerOptions { chars?: Array<{ id: number; name: string }>; now?: () => number; loginDelayMs?: number }

/** The wrapped connection: answers like ACE does (the login, the summaries rate limit, CharacterCreate), reports its close later. */
class FakeInner {
  datIterations = { portal: 0, cell: 0, language: 0 };
  loginProfile = EOR_LOGIN_PROFILE;
  isConnected = false;
  bridgeUrl = URL;
  listeners: ConnectionListener[] = [];
  connects: Array<{ account: string; password: string; at: number; iterations: { portal: number; cell: number; language: number } }> = [];
  disconnects = 0;
  disconnectAt: number[] = [];
  /** Every call in order, with replies: for the serialization checks. */
  log: string[] = [];
  summariesSeen: number[] = [];
  summariesDropped = 0;
  createsSeen: Uint8Array[] = [];
  /** The opcode of every message sent through sendMessage (the engine's CharacterEnterWorldRequest among them). */
  sentOps: number[] = [];
  characters: Array<{ id: number; name: string }>;
  accountName = 'lanternrunner';
  slots = 11;
  /** True = disconnect() counts and logs but emits nothing: the real ClientConnection reports no close for a socket shut during a login retry (detachSocket nulls the handlers, ClientConnection.ts:1209-1222). */
  silentDisconnect = false;
  /** False = a CharacterCreate is never answered (the create times out), or is answered by the test itself. */
  answerCreates = true;
  /** What the next CharacterCreate answers with. */
  nextCreate = { code: CREATE_RESPONSE.Ok as number, guid: 5000, name: 'Newbie' };
  /** Absent = the login succeeds. A function = the login's events instead (a refusal, silence). */
  loginScript: ((i: FakeInner) => void) | null = null;
  private lastSummaries = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;
  private readonly loginDelayMs: number;
  constructor(o: InnerOptions = {}) { this.characters = o.chars ?? [{ id: 1342177281, name: 'Aerin' }]; this.now = o.now ?? (() => Date.now()); this.loginDelayMs = o.loginDelayMs ?? 0; }
  setUrl(url: string): void { this.bridgeUrl = url; }
  connect(a: string, p: string): void {
    this.connects.push({ account: a, password: p, at: this.now(), iterations: { ...this.datIterations } });
    this.log.push('connect');
    this.isConnected = true;
    const go = (): void => { if (this.loginScript) this.loginScript(this); else this.login(); };
    if (this.loginDelayMs > 0) setTimeout(go, this.loginDelayMs); else queueMicrotask(go);
  }
  login(): void {
    this.emit({ type: 'connected' }); this.emit({ type: 'serverReached' }); this.emit({ type: 'handshakeComplete' });
    this.emit({ type: 'characterList', data: charListBytes(this.characters, this.accountName, this.slots) });
    this.emit(msg(GameMessageOpcode.DDD_EndDDD));
  }
  disconnect(): void {
    this.disconnects++; this.disconnectAt.push(this.now()); this.log.push('disconnect'); this.isConnected = false;
    if (this.silentDisconnect) return;
    queueMicrotask(() => this.emit({ type: 'disconnected', everOpened: true, deliberate: true }));
  }
  sendMessage(b: Uint8Array): void {
    const op = new DataView(b.buffer, b.byteOffset, b.length).getUint32(0, true);
    this.sentOps.push(op);
    if (op === OPCODE_SUMMARIES_REQUEST) {
      const t = this.now();
      this.log.push('req:summaries');
      if (t - this.lastSummaries < 2000) { this.summariesDropped++; this.log.push('drop:summaries'); return; } // ACE answers nothing
      this.lastSummaries = t; this.summariesSeen.push(t);
      queueMicrotask(() => { this.log.push('reply:summaries'); this.emit(msg(OPCODE_SUMMARIES_RESPONSE, summariesPayload())); });
    } else if (op === GameMessageOpcode.CharacterCreate) {
      this.createsSeen.push(b);
      this.log.push('req:create');
      const r = { ...this.nextCreate };
      if (!this.answerCreates) return;
      queueMicrotask(() => {
        this.log.push('reply:create');
        this.emit({ type: 'characterCreateResponse', data: { responseCode: r.code, characterGuid: r.guid, characterName: r.name } } as ConnectionEvent);
      });
    }
  }
  sendCharacterLogOff(): void { this.log.push('logoff'); }
  requestRoutinesGrant(): void { /* not under test */ }
  sendBridgeText(): void { /* not under test */ }
  handover(): void { /* not under test */ }
  async checkHealth(): Promise<never> { throw new Error('not under test'); }
  getLinkStatus(): never { throw new Error('not under test'); }
  getPacketLossPercentage(): number { return 0; }
  getDiagnostics(): never { throw new Error('not under test'); }
  on(l: ConnectionListener): void { this.listeners.push(l); }
  off(l: ConnectionListener): void { this.listeners = this.listeners.filter((x) => x !== l); }
  emit(e: ConnectionEvent): void { for (const l of this.listeners.slice()) l(e); }
}

const SIGN: HeadlessListOptions = { url: URL, username: 'lanternrunner', password: 'pw-one', withSummaries: true }; // privacy-scan: allow password=pw-one
const createOpts = (name: string, phases?: string[]): HeadlessCreateOptions => ({
  url: URL, username: 'lanternrunner', password: 'pw-one', characterName: name, buildMessage: createMessage, onPhase: phases ? (p) => { phases.push(p); } : undefined, // privacy-scan: allow password=pw-one
});

// -- DoorSession alone ---------------------------------------------------------------------------------------------

describe('DoorSession (fake timers)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** Runs the fake clock forward until `p` settles (or `maxMs` of fake time passes). */
  async function done<T>(p: Promise<T>, maxMs = 120_000): Promise<T> {
    let settled = false;
    void p.then(() => { settled = true; }, () => { settled = true; });
    for (let t = 0; !settled && t <= maxMs; t += 50) await vi.advanceTimersByTimeAsync(t === 0 ? 0 : 50);
    if (!settled) throw new Error(`did not settle within ${maxMs} fake ms`);
    return p;
  }

  function setup(innerOpts: InnerOptions = {}, dsOpts: DoorSessionOptions = {}) {
    const inner = new FakeInner(innerOpts);
    let made = 0;
    const session = new DoorSession({ makeConnection: () => { made++; return inner as unknown as NetConnection; }, win: null, ...dsOpts });
    const ends: DoorEnd[] = [];
    session.onEnd((e) => ends.push(e));
    return { inner, session, ends, made: () => made };
  }

  describe('one session for everything the door does', () => {
    it('sign-in, create, a refused name, create again, refresh and sign-out are ONE inner connect, and the connection is built once, lazily', async () => {
      const { inner, session, made } = setup();
      expect(made()).toBe(0); // nothing is built before the first sign-in
      expect(session.connection).toBeNull();
      const a = await done(session.signIn(SIGN));
      expect(a).toMatchObject({ kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [{ guid: 1342177281, name: 'Aerin', deleted: false }] });
      expect(session.live).toBe(true);
      expect(made()).toBe(1);
      const dc = session.connection;
      expect(dc).not.toBeNull();

      const phases: string[] = [];
      inner.nextCreate = { code: CREATE_RESPONSE.Ok, guid: 5001, name: 'Newbie' };
      expect(await done(session.create(createOpts('Newbie', phases)))).toMatchObject({ kind: 'created', name: 'Newbie', guid: 5001 });
      expect(phases).toEqual(['creating']); // the session was live: no sign-in phase
      inner.nextCreate = { code: CREATE_RESPONSE.NameInUse, guid: 0, name: '' };
      expect(await done(session.create(createOpts('Taken')))).toEqual({ kind: 'name_in_use' });
      expect(session.live).toBe(true); // a refused name keeps the session for the next attempt
      inner.nextCreate = { code: CREATE_RESPONSE.Ok, guid: 5002, name: 'Second' };
      expect(await done(session.create(createOpts('Second')))).toMatchObject({ kind: 'created', guid: 5002 });

      const r = await done(session.refresh(SIGN));
      expect(r).toMatchObject({ kind: 'listed' });
      // ACE sends no CharacterList after a create: the re-list carries the characters made since.
      expect(r.kind === 'listed' && r.characters.map((c) => c.name)).toEqual(['Aerin', 'Newbie', 'Second']);
      expect(r.kind === 'listed' && r.summaries).not.toBeNull();

      expect(session.signOut()).toBe(true);
      expect(inner.connects).toHaveLength(1);
      expect(inner.connects[0]).toMatchObject({ account: 'lanternrunner', password: 'pw-one' }); // privacy-scan: allow password=pw-one
      expect(made()).toBe(1);
      expect(session.connection).toBe(dc); // the same object throughout (S4's engine adopts it)
      expect(inner.disconnects).toBe(1);
      expect(inner.createsSeen).toHaveLength(3);
    });

    it('the dat iterations are pinned on the connection before the login goes out', async () => {
      const { inner, session } = setup();
      await done(session.signIn(SIGN));
      expect(inner.connects[0].iterations).toEqual({ portal: DAT_ITERATIONS.portal, cell: DAT_ITERATIONS.cell, language: DAT_ITERATIONS.local });
    });

    it('a create with no live session signs in first (one connect), then creates on it', async () => {
      const { inner, session } = setup();
      const phases: string[] = [];
      expect(await done(session.create(createOpts('Newbie', phases)))).toMatchObject({ kind: 'created' });
      expect(phases).toEqual(['connecting', 'creating']);
      expect(inner.connects).toHaveLength(1);
      expect(session.live).toBe(true);
    });

    it('a failed sign-in ends the session it opened; a create that gets no answer ends it too, and the next attempt signs in fresh', async () => {
      const { inner, session } = setup();
      inner.loginScript = (i) => { i.emit({ type: 'connected' }); i.emit(msg(GameMessageOpcode.AccountBoot, bootBody(PASSWORD_MISMATCH_BOOT_REASON))); };
      expect(await done(session.signIn(SIGN))).toEqual({ kind: 'failed', reason: 'credentials_refused' });
      expect(session.live).toBe(false);
      expect(inner.disconnects).toBe(1);

      inner.loginScript = null;
      await done(session.signIn(SIGN));
      expect(inner.connects).toHaveLength(2);
      inner.answerCreates = false; // the server never answers
      expect(await done(session.create(createOpts('Silent')))).toMatchObject({ kind: 'failed', reason: 'timeout' });
      expect(session.live).toBe(false);
      expect(inner.disconnects).toBe(2);
      inner.answerCreates = true;
      inner.nextCreate = { code: CREATE_RESPONSE.Ok, guid: 7, name: 'Good' };
      expect(await done(session.create(createOpts('Good')))).toMatchObject({ kind: 'created' });
      expect(inner.connects).toHaveLength(3);
    });

    it('a create the server answered with a refusal keeps the session: name taken or banned, a full account, rejected, heritage unavailable, database', async () => {
      const { inner, session } = setup();
      await done(session.signIn(SIGN));
      const answers: Array<[number, unknown]> = [
        [CREATE_RESPONSE.NameInUse, { kind: 'name_in_use' }], [CREATE_RESPONSE.NameBanned, { kind: 'name_banned' }],
        [CREATE_RESPONSE.Corrupt, { kind: 'failed', reason: 'rejected' }], [CREATE_RESPONSE.Pending, { kind: 'failed', reason: 'heritage_unavailable' }],
        [CREATE_RESPONSE.DatabaseDown, { kind: 'failed', reason: 'database' }],
      ];
      for (const [code, expected] of answers) {
        inner.nextCreate = { code, guid: 0, name: '' };
        expect(await done(session.create(createOpts('Nope'))), `code ${code}`).toMatchObject(expected as object);
        expect(session.live, `code ${code}`).toBe(true);
      }
      inner.nextCreate = { code: CREATE_RESPONSE.Ok, guid: 8, name: 'Fine' };
      expect(await done(session.create(createOpts('Fine')))).toMatchObject({ kind: 'created' });
      expect(inner.connects).toHaveLength(1);
      expect(inner.disconnects).toBe(0);

      // A full account is refused before anything is sent: no_slot, and the session stays.
      const full = setup();
      full.inner.slots = 1;
      await done(full.session.signIn(SIGN));
      expect(await done(full.session.create(createOpts('Extra')))).toMatchObject({ kind: 'failed', reason: 'no_slot' });
      expect(full.session.live).toBe(true);
      expect(full.inner.createsSeen).toHaveLength(0);
    });

    it('a create that loses the link ends the session: unreachable and connection_lost alike', async () => {
      const { inner, session, ends } = setup();
      await done(session.signIn(SIGN));
      inner.answerCreates = false;
      const p = session.create(createOpts('Newbie'));
      await vi.advanceTimersByTimeAsync(10);
      inner.emit({ type: 'disconnected', everOpened: false, deliberate: false });
      expect(await done(p)).toEqual({ kind: 'unreachable' });
      expect(session.live).toBe(false);
      expect(ends.map((e) => e.cause)).toEqual(['connection_lost']);
    });
  });

  describe('the queue: core calls never overlap', () => {
    it('sign-in, refresh and create asked at once run one after the other, on one connect', async () => {
      const { inner, session } = setup({ loginDelayMs: 500 });
      const a = session.signIn(SIGN);
      const r = session.refresh(SIGN);
      const c = session.create(createOpts('Newbie'));
      const all = await done(Promise.all([a, r, c]));
      expect(all[0].kind).toBe('listed');
      expect(all[1]).toMatchObject({ kind: 'listed' });
      expect(all[2]).toMatchObject({ kind: 'created' });
      // Each request leaves only after the previous one was answered: strict serialization.
      expect(inner.log).toEqual([
        'connect', 'req:summaries', 'reply:summaries', // sign-in
        'req:summaries', 'reply:summaries', // refresh (after the summaries gap)
        'req:create', 'reply:create',
      ]);
      expect(inner.connects).toHaveLength(1);
      expect(inner.summariesDropped).toBe(0);
    });

    it('work queued before a signOut() is dropped (it would sign in with credentials that just left)', async () => {
      const { inner, session } = setup({ loginDelayMs: 500 });
      const a = session.signIn(SIGN);
      const r = session.refresh(SIGN);
      await vi.advanceTimersByTimeAsync(100);
      session.signOut();
      expect(await done(r)).toEqual({ kind: 'unreachable' });
      await done(a);
      expect(inner.connects).toHaveLength(1); // the refresh never connected
    });

    it('signOut() ends a sign-in that waits on a connection that will not report, at once (not after the 30 s login timeout)', async () => {
      const { inner, session } = setup();
      inner.loginScript = () => undefined; // the socket never opens and says nothing
      const a = session.signIn(SIGN);
      await vi.advanceTimersByTimeAsync(100);
      session.signOut();
      expect(await done(a, 1000)).toEqual({ kind: 'unreachable' });
      inner.loginScript = null;
      const b = await done(session.signIn(SIGN), 10_000); // the queue is free again
      expect(b.kind).toBe('listed');
    });
  });

  describe('refresh: the summaries gap', () => {
    it('a refresh right after the sign-in waits for the 2 s gap ACE enforces (deferred, not dropped), and gets its answer', async () => {
      const { inner, session } = setup();
      await done(session.signIn(SIGN));
      const first = inner.summariesSeen[0];
      const p = session.refresh(SIGN);
      await vi.advanceTimersByTimeAsync(1900);
      expect(inner.summariesSeen).toHaveLength(1); // not sent yet
      const out = await done(p, 5000);
      expect(inner.summariesDropped).toBe(0); // ACE would have dropped it inside 2 s
      expect(inner.summariesSeen).toHaveLength(2);
      expect(inner.summariesSeen[1] - first).toBeGreaterThanOrEqual(2000);
      expect(inner.summariesSeen[1] - first).toBeLessThanOrEqual(SUMMARIES_MIN_GAP_MS + 100);
      expect(out).toMatchObject({ kind: 'listed' });
      expect(out.kind === 'listed' && out.summaries).not.toBeNull(); // the answer arrived
    });

    it('a refresh that is already past the gap goes at once', async () => {
      const { inner, session } = setup();
      await done(session.signIn(SIGN));
      await vi.advanceTimersByTimeAsync(SUMMARIES_MIN_GAP_MS + 10);
      const p = session.refresh(SIGN);
      await vi.advanceTimersByTimeAsync(0);
      expect(inner.summariesSeen).toHaveLength(2);
      await done(p);
    });

    it('a refresh with another account on a live session signs that one out first and logs in fresh (one end, one connect)', async () => {
      const { inner, session } = setup();
      await done(session.signIn(SIGN));
      const out = await done(session.refresh({ ...SIGN, username: 'someone', password: 'other' })); // privacy-scan: allow password=other
      expect(out.kind).toBe('listed');
      expect(inner.connects.map((c) => c.account)).toEqual(['lanternrunner', 'someone']);
      expect(inner.disconnects).toBe(1);
      expect(inner.connects[1].at - inner.disconnectAt[0]).toBeGreaterThanOrEqual(ACE_RELEASE_MS); // a fresh login after an end waits it out
    });
  });

  describe('a session that ends at the door: a banner, no login', () => {
    const cases: Array<[string, (i: FakeInner) => void, string, string | null]> = [
      // A real second-tab login: ACE boots the old session with CharacterError.Logon after its login, then the socket closes (ACE AuthenticationHandler.cs:216).
      ['a second tab took the account (CharacterError.Logon, then the close)', (i) => { i.emit({ type: 'error', characterError: CharacterError.Logon, loginRetryScheduled: false } as ConnectionEvent); i.emit({ type: 'disconnected', everOpened: true, deliberate: false }); }, 'account_ended', TODO_COPY.accountTakenElsewhere],
      ['an admin boot (AccountBoot)', (i) => i.emit(msg(GameMessageOpcode.AccountBoot, bootBody(' because another login took the account'))), 'account_ended', TODO_COPY.accountInUse],
      ['a dropped socket (a server boot or restart)', (i) => i.emit({ type: 'disconnected', everOpened: true, deliberate: false }), 'connection_lost', doorBannerText(connectionLostText())],
      ['serverTimeout', (i) => i.emit({ type: 'serverTimeout' } as ConnectionEvent), 'connection_lost', doorBannerText(connectionLostText())],
      ['AccountBanned', (i) => i.emit(msg(GameMessageOpcode.AccountBanned)), 'banned', fill(TODO_COPY.signInFailed, { reason: TODO_COPY.reasons.banned })],
    ];
    for (const [name, act, cause, banner] of cases) {
      it(`${name}: onEnd carries the banner, nothing reconnects by itself, and the next action signs in fresh after the release wait`, async () => {
        const { inner, session, ends } = setup();
        await done(session.signIn(SIGN));
        const endAt = Date.now();
        act(inner);
        expect(ends).toEqual([{ cause, banner }]);
        expect(session.live).toBe(false);
        expect(inner.disconnects).toBe(1); // closed properly: the bridge slot and ACE's session are freed
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(inner.connects).toHaveLength(1); // zero reconnects
        expect(ends).toHaveLength(1); // the late echo of our own close is not a second end

        const p = session.refresh(SIGN); // the player's next action
        await vi.advanceTimersByTimeAsync(0);
        const out = await done(p);
        expect(out.kind).toBe('listed');
        expect(inner.connects).toHaveLength(2); // exactly one more connect
        expect(session.live).toBe(true);
        expect(endAt).toBeGreaterThan(0);
      });
    }

    it('the next action after an end waits ACE_RELEASE_MS from that end before it connects (DoorSession\'s own spacing)', async () => {
      const { inner, session } = setup();
      await done(session.signIn(SIGN));
      inner.emit({ type: 'disconnected', everOpened: true, deliberate: false });
      const endAt = inner.disconnectAt[0];
      const p = session.signIn(SIGN);
      await vi.advanceTimersByTimeAsync(ACE_RELEASE_MS - 100);
      expect(inner.connects).toHaveLength(1);
      await done(p);
      expect(inner.connects).toHaveLength(2);
      expect(inner.connects[1].at - endAt).toBeGreaterThanOrEqual(ACE_RELEASE_MS);
    });

    it('a drop during a create ends the create (connection_lost) and the session; the banner is still set', async () => {
      const { inner, session, ends } = setup();
      await done(session.signIn(SIGN));
      inner.sendMessage = (b: Uint8Array) => { FakeInner.prototype.sendMessage.call(inner, b); inner.emit({ type: 'disconnected', everOpened: true, deliberate: false }); };
      inner.nextCreate = { code: CREATE_RESPONSE.Ok, guid: 9, name: 'x' };
      // The drop arrives before the response: the response is never delivered, as on a real drop.
      const orig = inner.emit.bind(inner);
      inner.emit = (e) => { if (e.type !== 'characterCreateResponse') orig(e); };
      const out = await done(session.create(createOpts('Newbie')));
      expect(out).toMatchObject({ kind: 'failed', reason: 'connection_lost' });
      expect(session.live).toBe(false);
      expect(ends.map((e) => e.cause)).toEqual(['connection_lost']);
    });
  });

  describe('the idle cap', () => {
    it('no door operation for 30 minutes closes the session quietly; the next action signs in fresh', async () => {
      const { inner, session, ends } = setup();
      await done(session.signIn(SIGN));
      await vi.advanceTimersByTimeAsync(DOOR_IDLE_CAP_MS - 200);
      expect(session.live).toBe(true);
      expect(inner.disconnects).toBe(0);
      await vi.advanceTimersByTimeAsync(400);
      expect(session.live).toBe(false);
      expect(inner.disconnects).toBe(1); // CharacterLogOff + Disconnect (the connection's own disconnect)
      expect(ends).toEqual([{ cause: 'idle', banner: null }]); // quiet: nothing went wrong
      expect(inner.connects).toHaveLength(1);

      const out = await done(session.refresh(SIGN));
      expect(out.kind).toBe('listed');
      expect(inner.connects).toHaveLength(2);
      expect(inner.connects[1].at - inner.disconnectAt[0]).toBeGreaterThanOrEqual(ACE_RELEASE_MS);
    });

    it('every door operation restarts the 30 minutes', async () => {
      const { inner, session } = setup();
      await done(session.signIn(SIGN));
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      await done(session.refresh(SIGN));
      await vi.advanceTimersByTimeAsync(DOOR_IDLE_CAP_MS - 5000); // 50 minutes after the sign-in
      expect(session.live).toBe(true);
      expect(inner.disconnects).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(session.live).toBe(false);
    });

    it('the engine\'s FRESH session ends by a release (the door had ended earlier by idle): the next door login still waits ACE_RELEASE_MS from that release (S4 review 2)', async () => {
      const { inner, session } = setup();
      await done(session.signIn(SIGN));
      await vi.advanceTimersByTimeAsync(DOOR_IDLE_CAP_MS + 1000); // the door's own session ended by idle: its flags are clear, its end is old
      expect(session.live).toBe(false);
      const conn = session.connection!;
      conn.connect('lanternrunner', 'pw-one'); // the engine logs in fresh on the shared connection
      await vi.advanceTimersByTimeAsync(10_000);
      expect(inner.connects).toHaveLength(2);
      conn.releaseToDoor({ keep: false }); // the engine leaves: the session it had ends NOW
      const left = inner.disconnectAt[inner.disconnectAt.length - 1];
      await vi.advanceTimersByTimeAsync(200); // a click on "create" a moment later
      expect(await done(session.create(createOpts('Soon')))).toMatchObject({ kind: 'created' });
      expect(inner.connects).toHaveLength(3);
      expect(inner.connects[2].at - left).toBeGreaterThanOrEqual(ACE_RELEASE_MS);
    });

    describe('a session the engine handed back kept after a logoff (S5)', () => {
      /** The engine adopted the session, entered the world, and leaves on a logoff: released kept, the list not yet arrived. */
      const loggedOff = async () => {
        const rig = setup();
        await done(rig.session.signIn(SIGN));
        const conn = rig.session.connection!;
        conn.connect('lanternrunner', 'pw-one'); // adopt
        await vi.advanceTimersByTimeAsync(5);
        conn.sendMessage(enterWorldPacket()); // in the world: no longer at select
        conn.releaseToDoor({ keep: true });
        return { ...rig, conn };
      };
      const list = (chars: Array<{ id: number; name: string }>): ConnectionEvent => ({ type: 'characterList', data: charListBytes(chars, 'lanternrunner') });

      it('the idle cap is re-armed from the release: 30 minutes of nothing ends the session quietly', async () => {
        const { inner, session, ends } = await loggedOff();
        inner.emit(list([{ id: 1342177281, name: 'Aerin' }]));
        await vi.advanceTimersByTimeAsync(DOOR_IDLE_CAP_MS - 1000);
        expect(session.live).toBe(true);
        await vi.advanceTimersByTimeAsync(2000);
        expect(session.live).toBe(false);
        expect(ends).toEqual([{ cause: 'idle', banner: null }]);
      });

      it('the post-logoff list replaces the sign-in\'s and is announced once; a list already cached when the engine leaves is applied at the release', async () => {
        const { inner, session, conn } = await loggedOff();
        const got: number[][] = [];
        session.onRelist((l) => got.push(l.characters.map((c) => c.guid)));
        inner.emit(list([{ id: 1342177281, name: 'Aerin' }, { id: 7, name: 'Seven' }]));
        expect(got).toEqual([[1342177281, 7]]);
        // the other order: the list reached the connection while the engine still owned it
        conn.connect('lanternrunner', 'pw-one');
        await vi.advanceTimersByTimeAsync(5);
        conn.sendMessage(enterWorldPacket()); // in the world
        inner.emit(list([{ id: 9, name: 'Nine' }]));
        conn.releaseToDoor({ keep: true });
        expect(got).toEqual([[1342177281, 7], [9]]);
      });

      it('no list within LOGOFF_LIST_WAIT_MS ends the session (quiet end, disconnect, release wait stamped); a list in time cancels the wait', async () => {
        const a = await loggedOff();
        await vi.advanceTimersByTimeAsync(LOGOFF_LIST_WAIT_MS - 100);
        expect(a.session.live).toBe(true);
        expect(a.inner.disconnects).toBe(0);
        await vi.advanceTimersByTimeAsync(200);
        expect(a.session.live).toBe(false);
        expect(a.inner.disconnects).toBe(1);
        expect(a.ends).toEqual([{ cause: 'logoff_not_kept', banner: null }]);
        const out = await done(a.session.refresh(SIGN));
        expect(out.kind).toBe('listed');
        expect(a.inner.connects).toHaveLength(2);
        expect(a.inner.connects[1].at - a.inner.disconnectAt[0]).toBeGreaterThanOrEqual(ACE_RELEASE_MS);

        const b = await loggedOff();
        await vi.advanceTimersByTimeAsync(LOGOFF_LIST_WAIT_MS - 1000);
        b.inner.emit(list([{ id: 1342177281, name: 'Aerin' }]));
        await vi.advanceTimersByTimeAsync(LOGOFF_LIST_WAIT_MS * 2);
        expect(b.session.live).toBe(true); // the wait did not fire; only the idle cap (30 min) is left
        expect(b.ends).toEqual([]);
      });

      it('the session dropping while it waits is one connection_lost end, and the wait does not end it a second time', async () => {
        const { inner, session, ends } = await loggedOff();
        inner.emit({ type: 'disconnected', everOpened: true, deliberate: false });
        await vi.advanceTimersByTimeAsync(LOGOFF_LIST_WAIT_MS * 2);
        expect(session.live).toBe(false);
        expect(ends.map((e) => e.cause)).toEqual(['connection_lost']);
      });

      it('a second tab taking the account while the session is kept at the door is the S3 account_ended end', async () => {
        const { inner, session, ends } = await loggedOff();
        inner.emit(list([{ id: 1342177281, name: 'Aerin' }]));
        inner.emit({ type: 'error', characterError: CharacterError.Logon, loginRetryScheduled: false } as ConnectionEvent);
        inner.emit({ type: 'disconnected', everOpened: true, deliberate: false });
        await vi.advanceTimersByTimeAsync(10);
        expect(session.live).toBe(false);
        expect(ends).toEqual([{ cause: 'account_ended', banner: TODO_COPY.accountTakenElsewhere }]);
      });

      it('Play while the list has not come yet hands the session to the engine: the wait stops and ends nothing', async () => {
        const { session, ends, conn } = await loggedOff();
        session.yieldToEngine();
        conn.connect('lanternrunner', 'pw-one');
        await vi.advanceTimersByTimeAsync(LOGOFF_LIST_WAIT_MS * 2);
        expect(ends).toEqual([]);
      });
    });

    it('while the engine owns the session the cap does not end it (S4: the engine plays on it)', async () => {
      const { inner, session, ends } = setup();
      await done(session.signIn(SIGN));
      session.connection!.connect('lanternrunner', 'pw-one'); // the engine adopts
      expect(session.connection!.owner).toBe('engine');
      await vi.advanceTimersByTimeAsync(DOOR_IDLE_CAP_MS + 60_000);
      expect(ends).toEqual([]);
      expect(inner.disconnects).toBe(0);
    });
  });

  describe('pagehide', () => {
    function fakeWin() {
      const handlers = new Map<string, () => void>();
      const win = {
        addEventListener: (t: string, fn: () => void) => { handlers.set(t, fn); },
        removeEventListener: (t: string, fn: () => void) => { if (handlers.get(t) === fn) handlers.delete(t); },
      } as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>;
      return { win, handlers };
    }

    it('disconnects the session while the door owns it; the next action signs in fresh', async () => {
      const w = fakeWin();
      const { inner, session, ends } = setup({}, { win: w.win });
      expect(w.handlers.has('pagehide')).toBe(false); // listened for only once there is a connection
      await done(session.signIn(SIGN));
      expect(w.handlers.has('pagehide')).toBe(true);
      w.handlers.get('pagehide')!();
      expect(inner.disconnects).toBe(1);
      expect(session.live).toBe(false);
      expect(ends).toEqual([{ cause: 'page_hidden', banner: null }]);
      await done(session.refresh(SIGN));
      expect(inner.connects).toHaveLength(2);
    });

    it('pagehide during a sign-in that is still waiting: the in-flight call ends quietly, queued work is dropped (no login after a bfcache restore), no end is reported', async () => {
      const w = fakeWin();
      const { inner, session, ends } = setup({}, { win: w.win });
      inner.loginScript = () => { /* the server never answers */ };
      const first = session.signIn(SIGN);
      await vi.advanceTimersByTimeAsync(10);
      expect(inner.connects).toHaveLength(1);
      const queued = session.refresh(SIGN); // behind the sign-in: would log in again the moment the page came back
      w.handlers.get('pagehide')!();
      const [a, b] = await Promise.all([done(first), done(queued)]);
      expect(a).toEqual({ kind: 'unreachable' }); // the same quiet answer signOut gives, not a connection_lost failure
      expect(b).toEqual({ kind: 'unreachable' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(inner.connects).toHaveLength(1); // the queued refresh never connected
      expect(ends).toEqual([]); // the session was never live: nothing to report
      expect(session.live).toBe(false);
      inner.loginScript = null;
      await done(session.signIn(SIGN)); // work asked after the restore is unaffected
      expect(inner.connects).toHaveLength(2);
    });

    it('does nothing while the engine owns the session', async () => {
      const w = fakeWin();
      const { inner, session } = setup({}, { win: w.win });
      await done(session.signIn(SIGN));
      session.connection!.connect('lanternrunner', 'pw-one');
      w.handlers.get('pagehide')!();
      expect(inner.disconnects).toBe(0);
    });

    it('dispose() ends the session and stops listening', async () => {
      const w = fakeWin();
      const { inner, session } = setup({}, { win: w.win });
      await done(session.signIn(SIGN));
      session.dispose();
      expect(inner.disconnects).toBe(1);
      expect(w.handlers.has('pagehide')).toBe(false);
    });
  });
});

// -- the door around it ---------------------------------------------------------------------------------------------

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const ticks = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };

/** A clock that never waits: sleep returns at once and moves the time forward. Records every sleep. */
function recordingClock() {
  let t = 1_000_000;
  const sleeps: number[] = [];
  // hold(below): a sleep shorter than `below` (the summaries gap, never the release wait) parks until releaseHeld().
  let holdBelow = 0;
  const held: Array<() => void> = [];
  const sleep = async (ms: number): Promise<void> => {
    sleeps.push(ms);
    if (ms > 0 && ms < holdBelow) await new Promise<void>((r) => { held.push(r); });
    t += Math.max(0, ms);
  };
  return {
    clock: { now: () => t, sleep }, sleeps, advance: (ms: number) => { t += ms; }, now: () => t,
    hold: (below: number) => { holdBelow = below; },
    releaseHeld: () => { holdBelow = 0; for (const r of held.splice(0)) r(); },
  };
}

const FIX = resolve(__dirname, 'fixtures/dreamweave-chargen');
const CATALOG = (() => { const r = parseCatalog(JSON.parse(readFileSync(resolve(FIX, 'catalog-v1.json'), 'utf8'))); if (!r.ok) throw new Error(r.error); return r.catalog; })();

async function doorRig(o: { chars?: Array<{ id: number; name: string }>; handoff?: FrontDoorHandoff; listWaitMs?: number; serverStatus?: NonNullable<Parameters<typeof mountFrontDoor>[0]['overrides']>['serverStatus'] } = {}) {
  setAccountBackend(memoryBackend());
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
  const doc = win.document as Document;
  const ck = recordingClock();
  const inner = new FakeInner({ chars: o.chars ?? [], now: ck.now });
  let made = 0;
  const session = new DoorSession({ makeConnection: () => { made++; return inner as unknown as NetConnection; }, win: null, clock: ck.clock, listWaitMs: o.listWaitMs });
  const plays: Array<{ guid: number; live: boolean; disconnects: number }> = [];
  const rig = { win, doc, inner, session, ck, plays, made: () => made, door: null as unknown as ReturnType<typeof mountFrontDoor> };
  rig.door = mountFrontDoor({
    bridgeUrl: URL, doc,
    client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike,
    onPlay: (slot, sess) => { plays.push({ guid: slot.guid, live: session.live, disconnects: inner.disconnects }); o.handoff?.onPlay(slot, sess); },
    overrides: {
      doorSession: session, clock: ck.clock, serverStatus: o.serverStatus ?? null, prefill: async () => null,
      account: { server: 'dreamweave', bridgeUrl: URL, save: async () => undefined, getStored: async () => null, welcomeDelayMs: 0 },
      creator: {
        loadCatalog: async () => ({ ok: true as const, catalog: CATALOG }),
        create: createOnDoorSession(session, { server: 'dreamweave', bridgeUrl: URL }),
        random: (() => { let s = 21; return defaultRandomSource(() => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x1_0000_0000; }); })(),
      },
    },
  });
  await ticks(2);
  return rig;
}
type DoorRig = Awaited<ReturnType<typeof doorRig>>;

async function formSignIn(r: DoorRig, name = 'lanternrunner'): Promise<void> {
  const set = (id: string, v: string): void => { const i = r.doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new r.win.Event('input', { bubbles: true })); };
  set('dwfd-acct', name); set('dwfd-pw', 'pw-one');
  r.doc.querySelector('form')!.dispatchEvent(new r.win.Event('submit', { cancelable: true, bubbles: true }));
  await ticks(16);
}
const q = <E extends Element = HTMLElement>(r: DoorRig, sel: string): E => { const e = r.doc.querySelector<E>(sel); if (!e) throw new Error(`no ${sel}`); return e; };

describe('the door on one session', () => {
  it('Continue, creator, create, back, refresh, sign out = exactly 1 inner connect (and one connection object)', async () => {
    const r = await doorRig(); // an empty account: Continue lands on the creator
    await formSignIn(r);
    expect(r.door.state().view).toBe('creator');
    expect(r.inner.connects).toHaveLength(1);
    expect(r.door.state().session!.summaries).not.toBeNull();

    r.inner.nextCreate = { code: CREATE_RESPONSE.Ok, guid: 5001, name: 'Aelith Vane' };
    q<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks(24);
    expect(r.inner.createsSeen).toHaveLength(1);
    expect(r.door.state().view).toBe('character'); // back at the select screen
    expect(r.door.state().session!.characters.map((c) => c.guid)).toContain(5001);

    await r.door.refresh(); // the re-list on the way back (also started by the view change)
    await ticks(4);
    r.door.signOut();
    await ticks(4);
    expect(r.inner.connects).toHaveLength(1);
    expect(r.made()).toBe(1);
    expect(r.inner.disconnects).toBe(1);
    expect(r.door.state().session).toBeNull();
    r.door.dispose();
  });

  it('the release wait never applies to a live session: a re-list sleeps only the summaries gap even right after another session\'s end', async () => {
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }] });
    await formSignIn(r);
    expect(r.door.state().view).toBe('character');
    r.ck.sleeps.length = 0;
    // The engine's last session just ended (resume stamps it): a FRESH login would have to wait ACE_RELEASE_MS ...
    r.door.resume({ notice: null, engineEnded: true });
    await r.door.refresh();
    // ... but the door's own session is live, so nothing waits for ACE.
    expect(r.ck.sleeps.some((ms) => ms >= ACE_RELEASE_MS)).toBe(false);
    expect(r.inner.connects).toHaveLength(1);
    r.door.dispose();
  });

  it('idle() resolves at once while the session is live, and waits ACE_RELEASE_MS from the end once it is not', async () => {
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }] });
    await formSignIn(r);
    r.ck.sleeps.length = 0;
    await r.door.idle();
    expect(r.ck.sleeps).toEqual([]);
    r.door.signOut();
    await r.door.idle();
    expect(r.ck.sleeps).toEqual([ACE_RELEASE_MS]);
    r.door.dispose();
  });

  it('a session that ends at the door becomes the select screen\'s banner, logs nothing in, and the next action signs in fresh', async () => {
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }] });
    await formSignIn(r);
    expect(r.inner.connects).toHaveLength(1);

    r.inner.emit(msg(GameMessageOpcode.AccountBoot, bootBody(' because of a login elsewhere')));
    await ticks(4);
    expect(r.door.state().session!.notice).toBe(TODO_COPY.accountInUse);
    expect(r.door.state().session!.noticeKind).toBe('error');
    expect(r.doc.body.textContent).toContain(TODO_COPY.accountInUse);
    await ticks(10);
    expect(r.inner.connects).toHaveLength(1); // 0 reconnects

    await r.door.refresh(); // the next user action
    expect(r.inner.connects).toHaveLength(2);
    expect(r.ck.sleeps).toContain(ACE_RELEASE_MS); // the gate counted the release from the end it saw
    expect(r.door.state().session!.notice).toBeNull(); // back on a live session: the stale banner is gone
    r.door.dispose();
  });

  it('a second tab taking the account (the real wire: CharacterError.Logon, then the close) is one end with its own banner, not a server drop', async () => {
    let current = 'online';
    const timers: Array<() => void> = [];
    const status = { url: 'https://dw.test/relay/status', fetch: async () => ({ status: 200, ok: true, json: async () => ({ server: current }) }), setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; }, clearTimeout: () => undefined, now: () => Date.now(), visibility: { hidden: () => false, onChange: () => () => undefined } };
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }], serverStatus: status });
    await formSignIn(r);
    const ends: DoorEnd[] = [];
    r.session.onEnd((e) => ends.push(e));
    await ticks(4);

    r.inner.emit({ type: 'error', characterError: CharacterError.Logon, loginRetryScheduled: false } as ConnectionEvent);
    r.inner.emit({ type: 'disconnected', everOpened: true, deliberate: false });
    await ticks(4);
    expect(ends).toEqual([{ cause: 'account_ended', banner: TODO_COPY.accountTakenElsewhere }]); // exactly one end
    expect(r.door.state().session!.notice).toBe(TODO_COPY.accountTakenElsewhere);
    expect(r.door.state().session!.noticeKind).toBe('error');
    expect(TODO_COPY.accountTakenElsewhere).not.toBe(TODO_COPY.accountInUse); // "Log out there" is wrong under latest-wins

    // Not marked as a server drop: the server going away and coming back does not turn it into "The server is back".
    current = 'offline'; timers.splice(0).forEach((f) => f()); await ticks(4);
    current = 'online'; timers.splice(0).forEach((f) => f()); await ticks(4);
    expect(r.door.state().session!.notice).toBe(TODO_COPY.accountTakenElsewhere);

    // Control: the same sequence after a real drop IS swapped (so the check above can fail).
    await r.door.refresh(); // signs in fresh
    r.inner.emit({ type: 'disconnected', everOpened: true, deliberate: false });
    await ticks(4);
    expect(r.door.state().session!.notice).toBe(doorBannerText(connectionLostText()));
    current = 'offline'; timers.splice(0).forEach((f) => f()); await ticks(4);
    current = 'online'; timers.splice(0).forEach((f) => f()); await ticks(4);
    expect(r.door.state().session!.notice).not.toBe(doorBannerText(connectionLostText()));
    expect(r.door.state().session!.notice).not.toBeNull();
    r.door.dispose();
  });

  it('a dropped connection is the engine\'s lost-connection banner (advice cut), marked so "The server is back" can replace it', async () => {
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }] });
    await formSignIn(r);
    r.inner.emit({ type: 'disconnected', everOpened: true, deliberate: false });
    await ticks(4);
    expect(r.door.state().session!.notice).toBe(doorBannerText(connectionLostText()));
    r.door.dispose();
  });

  /** What main.ts does at its connection site and its connect: the real tag on the URL, the DreamWeave engine's profile, then connect(). */
  const engineConnect = (conn: ReturnType<FrontDoorHandoff['takeConnection']> & object, account = 'lanternrunner', secret = 'pw-one'): ConnectionEvent[] => { // privacy-scan: allow secret=pw-one
    const seen: ConnectionEvent[] = [];
    conn.on((e) => seen.push(e));
    conn.setUrl(PreworldReporter.prototype.tagUrl.call({ trace: 'a1b2c3d4e5f60718' }, URL) as string);
    const era = eraProfile(EOR_ERA_ID)!;
    conn.loginProfile = new LoginCaseFallback(passwordCaseFor(era.login, dreamweaveWorld().emu)).profile(era.login);
    conn.connect(account, secret);
    return seen;
  };
  const enterWorldRequest = (guid: number): Uint8Array => { const w = new BinaryWriter(16); w.writeUInt32(GameMessageOpcode.CharacterEnterWorldRequest); w.writeUInt32(guid); return w.toBuffer(); };
  /** A hand-off whose timers are recorded and whose waits fire at once (the wait lengths are what the tests read). */
  const fastHandoff = () => {
    const timers: number[] = [];
    const handoff = new FrontDoorHandoff({ setTimer: (fn, ms) => { timers.push(ms); if (ms !== ENTER_TIMEOUT_MS) setTimeout(fn, 0); return 0; }, clearTimer: () => undefined, perfNow: () => 0 });
    return { handoff, timers, waits: () => timers.filter((ms) => ms !== ENTER_TIMEOUT_MS) };
  };

  it('Play on a live session (S4): the engine\'s login is released at +0 ms, nothing is disconnected or connected, and the engine adopts the SAME session: the replay in order, then its EnterWorldRequest on the same inner connection', async () => {
    const { handoff, waits } = fastHandoff();
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }], handoff });
    handoff.attach(r.door);
    r.door.markFilesReady();
    await formSignIn(r);
    expect(r.session.live).toBe(true);
    r.ck.sleeps.length = 0;

    let released = false;
    const login = handoff.takeLogin()!;
    void login.then(() => { released = true; });
    q<HTMLButtonElement>(r, '.dwfs-play').click();
    await ticks(2); // microtask-short: no timer, no sleep
    expect(released).toBe(true);
    expect(waits()).toEqual([]); // the hand-off waited for nothing
    expect(r.ck.sleeps).toEqual([]); // and neither did the door's idle()
    expect(r.plays).toEqual([{ guid: 1342177281, live: true, disconnects: 0 }]); // the session was NOT ended for Play
    expect(r.session.live).toBe(true);

    // main.ts at its connection site and its connect
    const conn = hookAdoptConnection(handoff)!;
    expect(conn).toBe(r.session.connection);
    const seen = engineConnect(conn);
    await ticks(2);
    expect(r.inner.connects).toHaveLength(1); // the sign-in's: Play logged nobody in
    expect(r.inner.disconnects).toBe(0);
    expect(seen.map((e) => e.type)).toEqual(['connected', 'serverReached', 'handshakeComplete', 'characterList']);
    // handoff.characterList('connecting' -> 'enter') from the replayed list
    const slots = parseCharacterList(seen[3].data as Uint8Array).characters.map((c) => ({ id: String(c.id), name: c.name, deleteTime: c.deleteTime }));
    expect(handoff.characterList(slots, { resuming: false })).toMatchObject({ kind: 'enter', slot: { id: '1342177281' } });
    // the engine's enter goes out on the same inner connection
    conn.sendMessage(enterWorldRequest(1342177281));
    expect(r.inner.sentOps).toContain(GameMessageOpcode.CharacterEnterWorldRequest);
    r.door.dispose();
  });

  it('Play with files still downloading keeps the door\'s session until the hand-off, and then hands it over live', async () => {
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }], handoff: new FrontDoorHandoff({ setTimer: () => 0, clearTimer: () => undefined, perfNow: () => 0 }) });
    await formSignIn(r);
    q<HTMLButtonElement>(r, '.dwfs-play').click(); // files not ready: Play waits
    await ticks(6);
    expect(r.plays).toEqual([]);
    expect(r.session.live).toBe(true);
    expect(r.inner.disconnects).toBe(0);
    r.door.markFilesReady();
    await ticks(6);
    expect(r.plays).toEqual([{ guid: 1342177281, live: true, disconnects: 0 }]);
    expect(r.inner.disconnects).toBe(0);
    r.door.dispose();
  });

  describe('Play while the door is still working', () => {
    const handoffRig = async () => {
      const f = fastHandoff();
      const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }], handoff: f.handoff });
      f.handoff.attach(r.door);
      r.door.markFilesReady();
      await formSignIn(r);
      return { r, handoff: f.handoff, waits: f.waits };
    };
    /** True once `p` has settled (a promise nobody awaits must still end: no pending promise left behind). */
    const watch = (p: Promise<unknown>) => { const w = { settled: false }; void p.then(() => { w.settled = true; }, () => { w.settled = true; }); return w; };

    it('(a) during a re-list sleeping in the summaries gap: the re-list ends without asking anything, the session stays up and is adopted, no wait, nothing left pending', async () => {
      const { r, handoff, waits } = await handoffRig();
      const asked = r.inner.summariesSeen.length + r.inner.summariesDropped;
      r.ck.hold(ACE_RELEASE_MS);
      const refreshed = watch(r.door.refresh());
      await ticks(6);
      expect(refreshed.settled).toBe(false); // asleep in the gap
      r.ck.sleeps.length = 0;
      const login = handoff.takeLogin()!;
      const loginOut = watch(login);
      q<HTMLButtonElement>(r, '.dwfs-play').click();
      await ticks(12);
      expect(r.plays).toEqual([{ guid: 1342177281, live: true, disconnects: 0 }]);
      r.ck.releaseHeld(); // the gap sleep ends: the re-list must find its work stale and do nothing
      await ticks(24);
      expect(refreshed.settled).toBe(true);
      expect(loginOut.settled).toBe(true);
      expect(waits()).toEqual([]);
      expect(r.inner.connects).toHaveLength(1);
      expect(r.inner.summariesSeen.length + r.inner.summariesDropped).toBe(asked); // nothing was asked beside the engine
      expect(r.inner.disconnects).toBe(0);
      expect(r.session.live).toBe(true);
      await r.door.idle();
      r.door.dispose();
    });

    it('(b) with a create in flight: the create ends, the session stays up, the login is released at once, nothing left pending', async () => {
      const { r, handoff, waits } = await handoffRig();
      r.inner.answerCreates = false; // the create is sent and never answered
      const creating = watch(r.session.create(createOpts('Slow')));
      await ticks(6);
      expect(r.inner.createsSeen).toHaveLength(1);
      expect(creating.settled).toBe(false);
      r.ck.sleeps.length = 0;
      const login = handoff.takeLogin()!;
      const loginOut = watch(login);
      q<HTMLButtonElement>(r, '.dwfs-play').click();
      await ticks(24);
      expect(creating.settled).toBe(true);
      expect(loginOut.settled).toBe(true);
      expect(waits()).toEqual([]);
      expect(r.ck.sleeps).toEqual([]);
      expect(r.plays).toEqual([{ guid: 1342177281, live: true, disconnects: 0 }]);
      expect(r.inner.connects).toHaveLength(1);
      expect(r.session.live).toBe(true);
      r.door.dispose();
    });

    it('(c) during a sign-in on a connection that never answers: that sign-in is closed, and the engine\'s login (a fresh one) still waits ACE_RELEASE_MS from that end', async () => {
      const { r, handoff } = await handoffRig();
      r.inner.emit({ type: 'disconnected', everOpened: true, deliberate: false }); // the session ends at the door ...
      await ticks(4);
      r.inner.loginScript = () => { /* ... and the next login is never answered */ };
      const signing = watch(r.door.refresh());
      await ticks(10);
      expect(r.inner.connects).toHaveLength(2);
      expect(signing.settled).toBe(false);
      r.inner.silentDisconnect = true; // the close of a hung login reports nothing: only the door's own abort can settle the sign-in
      r.ck.sleeps.length = 0;
      const login = handoff.takeLogin()!;
      const loginOut = watch(login);
      q<HTMLButtonElement>(r, '.dwfs-play').click();
      await ticks(24);
      expect(signing.settled).toBe(true);
      expect(loginOut.settled).toBe(true);
      expect(r.ck.sleeps).toContain(ACE_RELEASE_MS);
      expect(r.inner.connects).toHaveLength(2); // Play opened nothing
      expect(r.session.live).toBe(false);
      expect(r.inner.disconnects).toBe(2); // the hung sign-in was closed too
      r.door.dispose();
    });
  });

  it('Play after the door\'s session ended (a drop at the door) still waits ACE_RELEASE_MS and forwards a REAL connect on the same connection', async () => {
    const { handoff, waits } = fastHandoff();
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }], handoff });
    handoff.attach(r.door);
    r.door.markFilesReady();
    await formSignIn(r);
    r.inner.emit({ type: 'disconnected', everOpened: true, deliberate: false });
    await ticks(4);
    expect(r.session.live).toBe(false);
    r.ck.sleeps.length = 0;
    const login = handoff.takeLogin()!;
    let released = false;
    void login.then(() => { released = true; });
    q<HTMLButtonElement>(r, '.dwfs-play').click();
    await ticks(12);
    expect(released).toBe(true);
    expect(r.ck.sleeps).toContain(ACE_RELEASE_MS); // the door's idle(): the release counted from the end it saw
    expect(waits()).toEqual([]); // the engine itself left nothing to wait for
    const conn = hookAdoptConnection(handoff)!;
    expect(conn).toBe(r.session.connection);
    engineConnect(conn);
    expect(r.inner.connects).toHaveLength(2); // a real login
    expect(r.inner.connects[1].account).toBe('lanternrunner');
    r.door.dispose();
  });

  it('leave -> releaseToDoor({keep:false}) -> the door; the next Play signs in fresh after ACE_RELEASE_MS and adopts the NEXT live session: one connection object throughout', async () => {
    const { handoff, waits } = fastHandoff();
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }], handoff });
    handoff.attach(r.door);
    r.door.markFilesReady();
    await formSignIn(r);
    const conn0 = r.session.connection!;
    expect(handoff.takeConnection()).toBe(conn0);

    // Play 1: adopted.
    const login1 = handoff.takeLogin()!;
    q<HTMLButtonElement>(r, '.dwfs-play').click();
    await login1;
    engineConnect(hookAdoptConnection(handoff)!);
    await ticks(2);
    expect(r.inner.connects).toHaveLength(1);
    expect(conn0.owner).toBe('engine');

    // The leave main.ts makes (a failed enter, a logout in S4): the session ends, the door has it again.
    expect(handoff.leaving(undefined, { noRelist: true }, 'connection_lost')).toBe('door');
    hookLeaveEnd(handoff, () => { throw new Error('the old disconnect path must not run with a door connection'); });
    expect(r.inner.disconnects).toBe(1);
    expect(conn0.owner).toBe('door');
    expect(r.session.live).toBe(false); // the door's session object knows it ended

    // runLauncher again: the door resumes on select; Play 2 (no automatic re-list: noRelist).
    r.ck.sleeps.length = 0;
    const login2 = handoff.takeLogin()!;
    await ticks(2);
    expect(r.door.state().view).toBe('character');
    q<HTMLButtonElement>(r, '.dwfs-play').click();
    await ticks(12);
    await login2;
    expect(r.ck.sleeps).toContain(ACE_RELEASE_MS); // the door's idle(): fresh login ahead, the end is stamped
    expect(waits().some((ms) => ms > 0 && ms <= ACE_RELEASE_MS)).toBe(true); // and the hand-off's own wait after the leave
    expect(handoff.takeConnection()).toBe(conn0);
    const seen = engineConnect(handoff.takeConnection()!);
    expect(r.inner.connects).toHaveLength(2); // a fresh login: the old session was ended
    await ticks(2);
    r.inner.login(); // ACE answers it
    await ticks(2);
    expect(seen.some((e) => e.type === 'characterList')).toBe(true);
    expect(r.made()).toBe(1); // exactly one connection object across all of it
    expect(r.session.connection).toBe(conn0);
    r.door.dispose();
  });

  it('the re-list after a leave signs in fresh (after ACE_RELEASE_MS) on the same connection, and the NEXT Play adopts that session at +0 ms', async () => {
    const { handoff, waits } = fastHandoff();
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }], handoff });
    handoff.attach(r.door);
    r.door.markFilesReady();
    await formSignIn(r);
    const conn0 = r.session.connection!;
    const login1 = handoff.takeLogin()!;
    q<HTMLButtonElement>(r, '.dwfs-play').click();
    await login1;
    engineConnect(hookAdoptConnection(handoff)!);
    await ticks(2);
    handoff.leaving(undefined, undefined, 'connection_lost');
    hookLeaveEnd(handoff, () => { throw new Error('unreachable'); });
    r.ck.sleeps.length = 0;
    void handoff.takeLogin(); // runLauncher: the door resumes and (its refresh delay passed at once) lists the account again
    await ticks(24);
    expect(r.inner.connects).toHaveLength(2); // the re-list's fresh sign-in
    expect(r.ck.sleeps).toContain(ACE_RELEASE_MS);
    expect(r.session.live).toBe(true);
    expect(r.session.connection).toBe(conn0);

    r.ck.sleeps.length = 0;
    const waitsBefore = waits().length;
    q<HTMLButtonElement>(r, '.dwfs-play').click();
    await ticks(2);
    // The leave stamped the release window a moment ago, but the session is live again: Play waits for nothing.
    expect(waits()).toHaveLength(waitsBefore);
    expect(r.ck.sleeps).toEqual([]);
    const seen = engineConnect(handoff.takeConnection()!);
    await ticks(2);
    expect(r.inner.connects).toHaveLength(2); // adopted: no third login
    expect(seen.map((e) => e.type)).toEqual(['connected', 'serverReached', 'handshakeComplete', 'characterList']);
    expect(r.made()).toBe(1);
    r.door.dispose();
  });

  /** main.ts's onCharacterLogOff on the door route: the leave runs inside the engine's handler of ACE's CharacterLogOff. */
  const engineLeavesOnLogoff = (conn: DoorConnection, handoff: FrontDoorHandoff, why = 'exit_logoff'): void => {
    conn.on((e) => {
      if (e.type !== 'message' || (e.data as { opcode?: number }).opcode !== GameMessageOpcode.CharacterLogOff) return;
      expect(handoff.leaving(undefined, undefined, why)).toBe('door');
      hookLeaveEnd(handoff, () => { throw new Error('the old disconnect path must not run with a door connection'); });
    });
  };
  /** What ACE sends on a character logoff, in its order (Session.SendFinalLogOffMessages): CharacterLogOff, CharacterList, ServerName. */
  const aceLogoff = (inner: FakeInner, chars: Array<{ id: number; name: string }>): void => {
    inner.characters = chars;
    inner.emit(msg(GameMessageOpcode.CharacterLogOff));
    inner.emit({ type: 'characterList', data: charListBytes(chars, 'lanternrunner') });
    inner.emit({ type: 'serverName', data: { serverName: 'DreamWeave', currentConnections: 1, maxConnections: 200 } } as ConnectionEvent);
  };

  it('Logout keeps the session (S5): sign-in, Play, logout, Play again is ONE inner connect, one summaries request after the logout (no sign-in), the select screen shows the post-logoff list, and the next Play adopts at +0 ms', async () => {
    const { handoff, waits } = fastHandoff();
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }], handoff });
    handoff.attach(r.door);
    r.door.markFilesReady();
    await formSignIn(r);
    const conn = r.session.connection!;
    const summariesAtSignIn = r.inner.summariesSeen.length;
    expect(summariesAtSignIn).toBe(1);

    // Play 1: adopted.
    const login1 = handoff.takeLogin()!;
    q<HTMLButtonElement>(r, '.dwfs-play').click();
    await login1;
    const seen1 = engineConnect(hookAdoptConnection(handoff)!);
    await ticks(2);
    conn.sendMessage(enterWorldRequest(1342177281));
    engineLeavesOnLogoff(conn, handoff);

    // The logoff, with the list CHANGED (a character was added to the account meanwhile): the leave runs on the logoff event.
    seen1.length = 0;
    aceLogoff(r.inner, [{ id: 1342177281, name: 'Aerin' }, { id: 1342177299, name: 'Newbie' }]);
    expect(handoff.leaveKeepsSession()).toBe(true);
    expect(seen1.map((e) => e.type)).toEqual(['message']); // the engine never consumes the post-logoff list as a login's
    await ticks(2);
    expect(seen1.map((e) => e.type)).toEqual(['message', 'disconnected']); // its own end (gate, liveness, indicator cleanup), no socket touched
    expect(r.inner.disconnects).toBe(0);
    expect(conn.owner).toBe('door');
    expect(r.session.live).toBe(true);

    // runLauncher: the door comes back on the select screen from the post-logoff list. No sign-in follows: the only thing asked of the
    // server is ONE summaries request on the live session, for the levels and looks the list does not carry (spaced like any other).
    r.ck.sleeps.length = 0;
    const login2 = handoff.takeLogin()!;
    await ticks(24); // every hand-off timer fires at once in this rig: a re-list would have gone out by now
    expect(r.door.state().view).toBe('character');
    expect(r.door.state().session!.characters.map((c) => c.guid)).toEqual([1342177281, 1342177299]);
    expect(r.inner.summariesSeen).toHaveLength(summariesAtSignIn + 1);
    expect(r.inner.summariesSeen[summariesAtSignIn] - r.inner.summariesSeen[0]).toBeGreaterThanOrEqual(SUMMARIES_MIN_GAP_MS);
    expect(r.inner.connects).toHaveLength(1);
    expect(r.ck.sleeps).not.toContain(ACE_RELEASE_MS); // no release wait: nothing logged in
    r.ck.sleeps.length = 0;

    // Play 2: no wait, no login.
    const waitsBefore = waits().length;
    q<HTMLButtonElement>(r, '.dwfs-play').click();
    await ticks(2);
    await login2;
    expect(waits()).toHaveLength(waitsBefore);
    expect(r.ck.sleeps).toEqual([]);
    const seen2 = engineConnect(handoff.takeConnection()!);
    await ticks(2);
    expect(seen2.map((e) => e.type)).toEqual(['connected', 'serverReached', 'handshakeComplete', 'characterList', 'serverName']);
    expect(parseCharacterList(seen2[3].data as Uint8Array).characters.map((c) => c.id)).toEqual([1342177281, 1342177299]);
    expect(r.inner.connects).toHaveLength(1); // across sign-in, Play, logout, Play
    expect(r.inner.disconnects).toBe(0);
    expect(r.made()).toBe(1);
    r.door.dispose();
  });

  it('S5 note B: the summaries request queued after a kept logout never delays Play: a Play while it is waiting adopts at +0 ms, asks nothing beside the engine and makes no connect', async () => {
    const { handoff, waits } = fastHandoff();
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }], handoff });
    handoff.attach(r.door);
    r.door.markFilesReady();
    await formSignIn(r);
    const conn = r.session.connection!;
    const login1 = handoff.takeLogin()!;
    q<HTMLButtonElement>(r, '.dwfs-play').click();
    await login1;
    engineConnect(hookAdoptConnection(handoff)!);
    await ticks(2);
    conn.sendMessage(enterWorldRequest(1342177281));
    engineLeavesOnLogoff(conn, handoff);
    r.ck.hold(ACE_RELEASE_MS); // the summaries gap parks: the queued request has not gone out
    r.ck.sleeps.length = 0;
    aceLogoff(r.inner, [{ id: 1342177281, name: 'Aerin' }]);
    await ticks(2);
    const login2 = handoff.takeLogin()!;
    await ticks(12);
    const asked = r.inner.summariesSeen.length + r.inner.summariesDropped;
    expect(r.ck.sleeps.some((ms) => ms > 0 && ms < ACE_RELEASE_MS)).toBe(true); // the summaries request IS queued, parked in its gap
    expect(r.inner.connects).toHaveLength(1);
    const waitsBefore = waits().length;
    r.ck.sleeps.length = 0;
    q<HTMLButtonElement>(r, '.dwfs-play').click();
    await ticks(12);
    await login2;
    expect(waits()).toHaveLength(waitsBefore);
    expect(r.ck.sleeps).toEqual([]); // the hand-off's idle() was not even asked: the session is adoptable
    expect(r.plays[r.plays.length - 1]).toEqual({ guid: 1342177281, live: true, disconnects: 0 });
    const seen = engineConnect(handoff.takeConnection()!);
    await ticks(2);
    r.ck.releaseHeld(); // the gap ends: the queued request finds its work stale and does nothing
    await ticks(24);
    expect(seen.map((e) => e.type)).toContain('characterList');
    expect(r.inner.summariesSeen.length + r.inner.summariesDropped).toBe(asked);
    expect(r.inner.connects).toHaveLength(1);
    expect(r.inner.disconnects).toBe(0);
    expect(r.made()).toBe(1);
    r.door.dispose();
  });

  it('a logoff whose post-logoff list never comes ends the session after the wait and falls back: the door lists the account again on a fresh sign-in after ACE_RELEASE_MS', async () => {
    const { handoff } = fastHandoff();
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }], handoff, listWaitMs: 30 });
    handoff.attach(r.door);
    r.door.markFilesReady();
    await formSignIn(r);
    const conn = r.session.connection!;
    const login1 = handoff.takeLogin()!;
    q<HTMLButtonElement>(r, '.dwfs-play').click();
    await login1;
    engineConnect(hookAdoptConnection(handoff)!);
    await ticks(2);
    conn.sendMessage(enterWorldRequest(1342177281));
    engineLeavesOnLogoff(conn, handoff);
    r.inner.emit(msg(GameMessageOpcode.CharacterLogOff)); // ACE sent the logoff and then no list
    await ticks(2);
    expect(r.inner.disconnects).toBe(0); // still waiting
    expect(r.session.live).toBe(true);
    void handoff.takeLogin();
    await new Promise<void>((res) => { setTimeout(res, 80); }); // past the wait
    await ticks(24);
    expect(r.inner.disconnects).toBe(1); // the stale session ended: the door never sits on it
    expect(r.inner.connects).toHaveLength(2); // and listed the account again on a fresh login
    expect(r.inner.connects[1].at - r.inner.disconnectAt[0]).toBeGreaterThanOrEqual(ACE_RELEASE_MS);
    expect(r.session.live).toBe(true);
    expect(r.session.connection).toBe(conn);
    r.door.dispose();
  });

  it('signing out ends the session (CharacterLogOff + Disconnect) and a sign-in after it is a fresh connect', async () => {
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }] });
    await formSignIn(r);
    r.door.signOut();
    expect(r.inner.disconnects).toBe(1);
    expect(r.session.live).toBe(false);
    await formSignIn(r);
    expect(r.inner.connects).toHaveLength(2);
    expect(r.ck.sleeps).toContain(ACE_RELEASE_MS);
    r.door.dispose();
  });
});

// -- flag off ---------------------------------------------------------------------------------------------------------

describe('flag off and non-DreamWeave editions', () => {
  const pinned = (role: DatRole): DatFileStateV1 => {
    const pin = DAT_PINS[role];
    return { name: DAT_FILE_NAMES[role], size: pin?.size ?? 1000, sha256: pin?.sha256 ?? 'a'.repeat(64), pinned: !!pin, source: 'local', complete: true, resume: null, error: null };
  };
  const READY = (): DatStateV1 => ({ ...emptyState(), files: { portal: pinned('portal'), cell: pinned('cell'), local: pinned('local') } });

  it('the boot gate with the door off never creates a DoorSession (control: a mounted door creates exactly one)', async () => {
    created.n = 0;
    const gateClient = () => ({ sweep: async () => ({ ok: true }), readState: async () => READY(), dispose: () => undefined }) as never;
    await dreamweaveBootGate({ makeClient: gateClient, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x' } });
    await dreamweaveBootGate({ makeClient: gateClient, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x', frontDoor: false } });
    await dreamweaveBootGate({ makeClient: gateClient, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x' }, frontDoor: null });
    expect(created.n).toBe(0);

    // The control: the same module graph really does build one when the door is mounted (so the 0 above means something).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
    const door = mountFrontDoor({ bridgeUrl: URL, doc: win.document as Document, overrides: { serverStatus: null, prefill: async () => null } });
    expect(created.n).toBe(1);
    door.dispose();
  });

  it('a door given its own list (the test seams, the dev pages) never touches the DoorSession: its connection is never built', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
    const makeConnection = vi.fn(() => { throw new Error('no connection expected'); });
    const session = new DoorSession({ makeConnection, win: null });
    const door = mountFrontDoor({
      bridgeUrl: URL, doc: win.document as Document,
      overrides: { doorSession: session, serverStatus: null, prefill: async () => null, account: { server: 'dreamweave', bridgeUrl: URL, list: async () => ({ kind: 'listed', accountName: 'x', slotCount: 11, characters: [] }), save: async () => undefined, getStored: async () => null } },
    });
    await door.refresh();
    expect(makeConnection).not.toHaveBeenCalled();
    door.dispose();
  });
});
