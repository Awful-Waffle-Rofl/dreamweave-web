/**
 * DreamWeave front door, step S3: DoorSession (frontdoor/doorSession.ts) and the door's use of it.
 *
 * Two layers. DoorSession alone, over a fake wrapped connection that answers the way ACE does (login script, summaries
 * with ACE's 2 s drop rule, CharacterCreate responses), under fake timers. Then the real wiring (mountFrontDoor, the
 * select / creator screens, the hand-off controller) over the same fake, so the invariants hold for what the player does:
 * Continue, creator, create, back, refresh and sign out are ONE inner connect; Play ends the door's session before the
 * engine's login is released, with the ACE release wait counted from that end; a session that ends at the door is a
 * banner and never a login.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BinaryWriter, EOR_LOGIN_PROFILE, GameMessageOpcode, type ConnectionEvent, type ConnectionListener, type NetConnection,
} from '@ac/network';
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
  DOOR_IDLE_CAP_MS, DoorSession, SUMMARIES_MIN_GAP_MS, type DoorEnd, type DoorSessionOptions,
} from '../packages/renderer/src/dreamweave/frontdoor/doorSession.js';
import { DAT_ITERATIONS } from '../packages/renderer/src/dreamweave/files/pins.js';
import { PASSWORD_MISMATCH_BOOT_REASON } from '../packages/renderer/src/session/AccountBoot.js';
import { connectionLostText } from '../packages/renderer/src/ui/ConnectionNotices.js';
import { CREATE_RESPONSE, type HeadlessCreateOptions, type HeadlessListOptions } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import { ACE_RELEASE_MS, FrontDoorHandoff, doorBannerText } from '../packages/renderer/src/dreamweave/frontdoor/handoff.js';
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
  characters: Array<{ id: number; name: string }>;
  accountName = 'lanternrunner';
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
    this.emit({ type: 'characterList', data: charListBytes(this.characters, this.accountName) });
    this.emit(msg(GameMessageOpcode.DDD_EndDDD));
  }
  disconnect(): void {
    this.disconnects++; this.disconnectAt.push(this.now()); this.log.push('disconnect'); this.isConnected = false;
    queueMicrotask(() => this.emit({ type: 'disconnected', everOpened: true, deliberate: true }));
  }
  sendMessage(b: Uint8Array): void {
    const op = new DataView(b.buffer, b.byteOffset, b.length).getUint32(0, true);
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

    it('a failed sign-in ends the session it opened; a create failure other than a refused name ends it too, and the next attempt signs in fresh', async () => {
      const { inner, session } = setup();
      inner.loginScript = (i) => { i.emit({ type: 'connected' }); i.emit(msg(GameMessageOpcode.AccountBoot, bootBody(PASSWORD_MISMATCH_BOOT_REASON))); };
      expect(await done(session.signIn(SIGN))).toEqual({ kind: 'failed', reason: 'credentials_refused' });
      expect(session.live).toBe(false);
      expect(inner.disconnects).toBe(1);

      inner.loginScript = null;
      await done(session.signIn(SIGN));
      expect(inner.connects).toHaveLength(2);
      inner.nextCreate = { code: CREATE_RESPONSE.Corrupt, guid: 0, name: '' };
      expect(await done(session.create(createOpts('Bad')))).toMatchObject({ kind: 'failed', reason: 'rejected' });
      expect(session.live).toBe(false);
      expect(inner.disconnects).toBe(2);
      inner.nextCreate = { code: CREATE_RESPONSE.Ok, guid: 7, name: 'Good' };
      expect(await done(session.create(createOpts('Good')))).toMatchObject({ kind: 'created' });
      expect(inner.connects).toHaveLength(3);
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
      ['AccountBoot (a second tab took the account)', (i) => i.emit(msg(GameMessageOpcode.AccountBoot, bootBody(' because another login took the account'))), 'account_ended', TODO_COPY.accountInUse],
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
  return { clock: { now: () => t, sleep: async (ms: number) => { sleeps.push(ms); t += Math.max(0, ms); } }, sleeps, advance: (ms: number) => { t += ms; }, now: () => t };
}

const FIX = resolve(__dirname, 'fixtures/dreamweave-chargen');
const CATALOG = (() => { const r = parseCatalog(JSON.parse(readFileSync(resolve(FIX, 'catalog-v1.json'), 'utf8'))); if (!r.ok) throw new Error(r.error); return r.catalog; })();

async function doorRig(o: { chars?: Array<{ id: number; name: string }>; handoff?: FrontDoorHandoff } = {}) {
  setAccountBackend(memoryBackend());
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
  const doc = win.document as Document;
  const ck = recordingClock();
  const inner = new FakeInner({ chars: o.chars ?? [], now: ck.now });
  let made = 0;
  const session = new DoorSession({ makeConnection: () => { made++; return inner as unknown as NetConnection; }, win: null, clock: ck.clock });
  const plays: Array<{ guid: number; live: boolean; disconnects: number }> = [];
  const rig = { win, doc, inner, session, ck, plays, made: () => made, door: null as unknown as ReturnType<typeof mountFrontDoor> };
  rig.door = mountFrontDoor({
    bridgeUrl: URL, doc,
    client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike,
    onPlay: (slot, sess) => { plays.push({ guid: slot.guid, live: session.live, disconnects: inner.disconnects }); o.handoff?.onPlay(slot, sess); },
    overrides: {
      doorSession: session, clock: ck.clock, serverStatus: null, prefill: async () => null,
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

  it('a dropped connection is the engine\'s lost-connection banner (advice cut), marked so "The server is back" can replace it', async () => {
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }] });
    await formSignIn(r);
    r.inner.emit({ type: 'disconnected', everOpened: true, deliberate: false });
    await ticks(4);
    expect(r.door.state().session!.notice).toBe(doorBannerText(connectionLostText()));
    r.door.dispose();
  });

  it('Play ends the door\'s session BEFORE the engine\'s login is released, and the release wait counts from that end', async () => {
    const handoff = new FrontDoorHandoff({ setTimer: () => 0, clearTimer: () => undefined, perfNow: () => 0 });
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }], handoff });
    handoff.attach(r.door);
    r.door.markFilesReady();
    await formSignIn(r);
    expect(r.session.live).toBe(true);
    expect(r.inner.disconnects).toBe(0);
    r.ck.sleeps.length = 0;

    const seen: { disconnects: number; sleeps: number[] } = { disconnects: -1, sleeps: [] };
    const login = handoff.takeLogin()!; // the engine's runLauncher, parked on the door
    let released = false;
    void login.then(() => { released = true; seen.disconnects = r.inner.disconnects; seen.sleeps = [...r.ck.sleeps]; });
    q<HTMLButtonElement>(r, '.dwfs-play').click();
    await ticks(12);

    // The door's session was already ended when the hand-off callback ran: CharacterLogOff + Disconnect went out first.
    expect(r.plays).toEqual([{ guid: 1342177281, live: false, disconnects: 1 }]);
    expect(r.inner.log.filter((x) => x === 'disconnect')).toHaveLength(1);
    expect(released).toBe(true);
    expect(seen.disconnects).toBe(1);
    // ... and the engine's login was held for ACE_RELEASE_MS measured from that end (the door's idle(), handoff.deliver).
    expect(seen.sleeps).toEqual([ACE_RELEASE_MS]);
    expect(r.inner.connects).toHaveLength(1); // the door logged nobody in again
    r.door.dispose();
  });

  it('Play with files still downloading keeps the door\'s session until the hand-off actually happens', async () => {
    const r = await doorRig({ chars: [{ id: 1342177281, name: 'Aerin' }], handoff: new FrontDoorHandoff({ setTimer: () => 0, clearTimer: () => undefined, perfNow: () => 0 }) });
    await formSignIn(r);
    q<HTMLButtonElement>(r, '.dwfs-play').click(); // files not ready: Play waits
    await ticks(6);
    expect(r.plays).toEqual([]);
    expect(r.session.live).toBe(true);
    expect(r.inner.disconnects).toBe(0);
    r.door.markFilesReady();
    await ticks(6);
    expect(r.plays).toEqual([{ guid: 1342177281, live: false, disconnects: 1 }]);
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
