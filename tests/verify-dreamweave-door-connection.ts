/**
 * DreamWeave front door, step S2: DoorConnection (frontdoor/doorConnection.ts), the one session shared by the door and the engine.
 *
 * The wrapped connection is a fake that records connect / disconnect / sendMessage and lets a test emit events as
 * ClientConnection does. The CharacterList fixtures are built here byte by byte in ACE's GameMessageCharacterList
 * layout (not with the encoder under test), so encode(parse(fixture)) is checked against an independent writer.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  EOR_LOGIN_PROFILE, GameMessageOpcode, parseCharacterList, parseServerName,
  type ConnectionEvent, type ConnectionListener, type LoginProfile, type NetConnection,
} from '@ac/network';
import type { HeadlessConnection } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import {
  DoorConnection, REPLAY_EVENT_ORDER, encodeCharacterList, urlWithoutTrace,
} from '../packages/renderer/src/dreamweave/frontdoor/doorConnection.js';
import { PreworldReporter } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import { LoginCaseFallback, passwordCaseFor } from '../packages/renderer/src/session/LoginCredentialCase.js';
import { EOR_ERA_ID, ERA_PROFILES, eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { dreamweaveWorld } from '../packages/renderer/src/dreamweave/world.js';

afterEach(() => { vi.restoreAllMocks(); });

// -- fixtures: ACE GameMessageCharacterList, written by hand ------------------------------------------------------

interface FixtureChar { id: number; name: string; deleteTime: number }

function u32(v: number): number[] { return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]; }
/** WriteString16L: u16 length, the bytes, zero padding so (2 + length) is a multiple of 4. */
function s16(s: string): number[] {
  const bytes = [...s].map((c) => c.charCodeAt(0));
  const out = [bytes.length & 0xff, (bytes.length >>> 8) & 0xff, ...bytes];
  while (out.length % 4 !== 0) out.push(0);
  return out;
}
function aceCharacterList(chars: FixtureChar[], account = 'aerin', slots = 11, turbine = 1, throne = 1): Uint8Array {
  const out: number[] = [...u32(0), ...u32(chars.length)];
  for (const c of chars) out.push(...u32(c.id), ...s16(c.name), ...u32(c.deleteTime));
  out.push(...u32(0), ...u32(slots), ...s16(account), ...u32(turbine), ...u32(throne));
  return Uint8Array.from(out);
}
function serverNamePayload(name: string, cur = 3, max = 200): Uint8Array {
  return Uint8Array.from([...u32(cur), ...u32(max), ...s16(name)]);
}
function createOkPayload(guid: number, name: string): Uint8Array { return Uint8Array.from([...u32(1), ...u32(guid), ...s16(name)]); }

const AERIN = 1342177281;
const TALMOR = 1342177282;
const NEWBIE = 1342177299;

const LIST_0: FixtureChar[] = [];
const LIST_1: FixtureChar[] = [{ id: AERIN, name: 'Aerin', deleteTime: 0 }];
const LIST_3: FixtureChar[] = [
  { id: AERIN, name: 'Aerin', deleteTime: 0 },
  { id: TALMOR, name: 'Talmor the Wise', deleteTime: 86_400 },
  { id: 1342177290, name: 'Ob', deleteTime: 0 },
];

// -- the fake wrapped connection ----------------------------------------------------------------------------------

class FakeInner {
  datIterations = { portal: 1, cell: 2, language: 3 };
  loginProfile: LoginProfile = EOR_LOGIN_PROFILE;
  isConnected = false;
  bridgeUrl = 'ws://fake';
  listeners: ConnectionListener[] = [];
  connects: Array<[string, string]> = [];
  /** The third argument of each connect (the engine's keepRetryBudget), as the connection received it. */
  connectOpts: unknown[] = [];
  disconnects = 0;
  sent: Uint8Array[] = [];
  logOffs = 0;
  routinesRequests = 0;
  bridgeTexts: string[] = [];
  handovers = 0;
  /** connect / disconnect in call order, for ordering assertions. */
  calls: string[] = [];
  /** Like ClientConnection: disconnect() closes the socket and its close is reported LATER (flushClose), unless a new connect() replaced the socket first. */
  private closePending = false;
  setUrl(url: string): void { this.bridgeUrl = url; }
  connect(a: string, p: string, opts?: { keepRetryBudget?: boolean }): void { this.connects.push([a, p]); this.connectOpts.push(opts); this.calls.push('connect'); this.closePending = false; }
  disconnect(): void { this.disconnects++; this.calls.push('disconnect'); this.closePending = true; }
  /** The socket's close arrives: 'disconnected' with deliberate: true (ClientConnection.handleSocketEnded). */
  flushClose(): void {
    if (!this.closePending) return;
    this.closePending = false;
    this.emit({ type: 'disconnected', everOpened: true, deliberate: true });
  }
  sendMessage(b: Uint8Array): void { this.sent.push(b); }
  sendCharacterLogOff(): void { this.logOffs++; }
  requestRoutinesGrant(): void { this.routinesRequests++; }
  sendBridgeText(t: string): void { this.bridgeTexts.push(t); }
  handover(): void { this.handovers++; }
  async checkHealth(): Promise<never> { throw new Error('not under test'); }
  getLinkStatus(): never { throw new Error('not under test'); }
  getPacketLossPercentage(): number { return 0; }
  getDiagnostics(): never { throw new Error('not under test'); }
  on(l: ConnectionListener): void { this.listeners.push(l); }
  off(l: ConnectionListener): void { this.listeners = this.listeners.filter((x) => x !== l); }
  emit(e: ConnectionEvent): void { for (const l of this.listeners.slice()) l(e); }
}

function rig(o: { doorProfile?: LoginProfile } = {}) {
  const inner = new FakeInner();
  const dc = new DoorConnection(inner as unknown as NetConnection, o);
  const door: ConnectionEvent[] = [];
  const engine: ConnectionEvent[] = [];
  dc.onDoor((e) => door.push(e));
  dc.on((e) => engine.push(e));
  return { inner, dc, door, engine };
}

/** The events of a login up to character select, as ClientConnection emits them. */
function loginUpToSelect(inner: FakeInner, list: FixtureChar[] = LIST_1, account = 'aerin'): void {
  inner.emit({ type: 'connected' });
  inner.emit({ type: 'serverReached' });
  inner.emit({ type: 'timeSync', data: 1_234_567.5 }); // ConnectRequest's server clock, before the handshake completes
  inner.emit({ type: 'handshakeComplete' });
  inner.emit({ type: 'characterList', data: aceCharacterList(list, account) });
  inner.emit({ type: 'serverName', data: parseServerName(serverNamePayload('DreamWeave')) });
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const types = (es: ConnectionEvent[]) => es.map((e) => e.type);
const opcodeBytes = (op: number) => Uint8Array.from(u32(op));

describe('DoorConnection: replay on adoption', () => {
  it('REPLAY_EVENT_ORDER is exactly connected, serverReached, timeSync, handshakeComplete, characterList, serverName', () => {
    expect([...REPLAY_EVENT_ORDER]).toEqual(['connected', 'serverReached', 'timeSync', 'handshakeComplete', 'characterList', 'serverName']);
  });

  it('a live, same-account session at character select is replayed to the engine in order, with zero inner connects', async () => {
    const { inner, dc, door, engine } = rig();
    dc.door().connect('Aerin', 'pw');
    expect(inner.connects).toEqual([['Aerin', 'pw']]);
    loginUpToSelect(inner, LIST_3);
    expect(types(door)).toEqual(['connected', 'serverReached', 'timeSync', 'handshakeComplete', 'characterList', 'serverName']);
    expect(engine).toEqual([]);

    dc.connect('Aerin', 'pw');
    expect(dc.owner).toBe('engine');
    expect(inner.connects).toHaveLength(1); // the door's login only
    expect(engine).toEqual([]); // nothing synchronously: the replay is a macrotask
    await tick();

    expect(inner.connects).toHaveLength(1);
    expect(types(engine)).toEqual([...REPLAY_EVENT_ORDER]);
    const list = parseCharacterList(engine[4].data as Uint8Array);
    expect(list.characters).toEqual(LIST_3);
    expect(list.accountName).toBe('aerin');
    expect(engine[5].data).toEqual(parseServerName(serverNamePayload('DreamWeave')));
    // the replayed list is byte-for-byte the one the server sent
    expect(engine[4].data).toEqual(aceCharacterList(LIST_3));
    // the server clock the sky syncs to (main.ts case 'timeSync'): the payload as received
    expect(engine[2]).toEqual({ type: 'timeSync', data: 1_234_567.5 });
  });

  it('the account is compared as it goes on the wire (ASCII case-insensitive), and the password must match', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('Aerin', 'pw');
    loginUpToSelect(inner);
    expect(dc.canAdopt('AERIN', 'pw')).toBe(true);
    expect(dc.canAdopt('aerin', 'PW')).toBe(false);
    expect(dc.canAdopt('aerin2', 'pw')).toBe(false);
    dc.connect('AERIN', 'pw');
    await tick();
    expect(inner.connects).toHaveLength(1);
    expect(types(engine)).toHaveLength(6);
  });

  it('omits serverName from the replay when the session never received one', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    inner.emit({ type: 'connected' });
    inner.emit({ type: 'serverReached' });
    inner.emit({ type: 'handshakeComplete' });
    inner.emit({ type: 'characterList', data: aceCharacterList(LIST_1) });
    dc.connect('aerin', 'pw');
    await tick();
    expect(types(engine)).toEqual(['connected', 'serverReached', 'handshakeComplete', 'characterList']);
  });

  it('timeSync: the LAST one is replayed (payload and anchor flag as received), in its place in the order; none cached = none replayed; a new socket starts clean', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    inner.emit({ type: 'timeSync', data: 2_000_000.25, clockAnchor: true }); // ACE's periodic sync (every ~20 s) while the door waits
    dc.connect('aerin', 'pw');
    await tick();
    expect(types(engine)).toEqual([...REPLAY_EVENT_ORDER]);
    expect(engine[2]).toEqual({ type: 'timeSync', data: 2_000_000.25, clockAnchor: true });

    // A new socket forgets the old clock: this login saw none, so none is replayed.
    dc.releaseToDoor({ keep: false });
    inner.flushClose();
    engine.length = 0;
    dc.door().connect('aerin', 'pw');
    inner.emit({ type: 'connected' });
    inner.emit({ type: 'serverReached' });
    inner.emit({ type: 'handshakeComplete' });
    inner.emit({ type: 'characterList', data: aceCharacterList(LIST_1) });
    dc.connect('aerin', 'pw');
    await tick();
    expect(types(engine)).toEqual(['connected', 'serverReached', 'handshakeComplete', 'characterList']);
  });

  it('replays the LAST serverName', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    inner.emit({ type: 'serverName', data: parseServerName(serverNamePayload('Renamed', 9, 10)) });
    dc.connect('aerin', 'pw');
    await tick();
    expect(engine[5].data).toMatchObject({ serverName: 'Renamed', currentConnections: 9 });
  });

  it('a live inner event that arrives between connect and the replay is delivered AFTER the replay', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'pw');
    inner.emit({ type: 'message', data: { opcode: 1 } });
    expect(engine).toEqual([]);
    await tick();
    expect(types(engine)).toEqual([...REPLAY_EVENT_ORDER, 'message']);
  });

  it('a replayed list is a copy: an engine listener that scribbles on it does not corrupt the cache', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'pw');
    await tick();
    (engine[4].data as Uint8Array).fill(0xee);
    dc.releaseToDoor({ keep: true });
    dc.connect('aerin', 'pw');
    await tick();
    expect(parseCharacterList(engine[engine.length - 2].data as Uint8Array).characters).toEqual(LIST_1);
  });
});

describe('DoorConnection: when connect is forwarded', () => {
  it('a session that never logged in (nothing live) forwards connect', () => {
    const { inner, dc } = rig();
    dc.connect('aerin', 'pw');
    expect(inner.connects).toEqual([['aerin', 'pw']]);
    expect(dc.owner).toBe('engine');
  });

  it('a dead session (disconnected event) forwards connect', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    inner.emit({ type: 'disconnected' });
    expect(dc.session.live).toBe(false);
    dc.connect('aerin', 'pw');
    await tick();
    expect(inner.connects).toEqual([['aerin', 'pw'], ['aerin', 'pw']]);
    expect(engine).toEqual([]);
  });

  it('a different account forwards connect', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('talmor', 'pw');
    await tick();
    expect(inner.connects).toEqual([['aerin', 'pw'], ['talmor', 'pw']]);
    expect(engine).toEqual([]);
  });

  it('a session still short of the CharacterList (mid-login) forwards connect', () => {
    const { inner, dc } = rig();
    dc.door().connect('aerin', 'pw');
    inner.emit({ type: 'connected' });
    inner.emit({ type: 'serverReached' });
    dc.connect('aerin', 'pw');
    expect(inner.connects).toHaveLength(2);
  });

  it('a session that left character select (EnterWorld sent) forwards connect until a CharacterList arrives again', async () => {
    const { inner, dc } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.releaseToDoor({ keep: true });
    dc.door().sendMessage(opcodeBytes(GameMessageOpcode.CharacterEnterWorldRequest));
    expect(dc.session.atCharacterSelect).toBe(false);
    dc.connect('aerin', 'pw');
    expect(inner.connects).toHaveLength(2);
  });

  it('a new login resets the cache: the old list is not replayed into the new session', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner, LIST_3);
    dc.door().connect('aerin', 'pw'); // the door signs in again
    inner.emit({ type: 'connected' });
    expect(dc.canAdopt('aerin', 'pw')).toBe(false); // new socket, no list yet
    inner.emit({ type: 'characterList', data: aceCharacterList(LIST_1) });
    dc.connect('aerin', 'pw');
    await tick();
    expect(parseCharacterList(engine.find((e) => e.type === 'characterList')!.data as Uint8Array).characters).toEqual(LIST_1);
  });
});

describe('DoorConnection: channels and ownership', () => {
  it('door-owned events reach the door channel only; engine-owned events reach the engine channel only', async () => {
    const { inner, dc, door, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    inner.emit({ type: 'timeSync', data: 1 });
    expect(types(door)).toContain('timeSync');
    expect(engine).toEqual([]);

    dc.connect('aerin', 'pw');
    await tick();
    door.length = 0; engine.length = 0;
    inner.emit({ type: 'timeSync', data: 2 });
    inner.emit({ type: 'message', data: 'm' });
    expect(types(engine)).toEqual(['timeSync', 'message']);
    expect(door).toEqual([]);
  });

  it('other inner events pass through unchanged (same object) to the owner', () => {
    const { inner, dc, door } = rig();
    const err: ConnectionEvent = { type: 'error', error: 'boom', netErrorId: 'ID_NetError_CantSocket' };
    dc.door().connect('aerin', 'pw');
    inner.emit(err);
    expect(door[0]).toBe(err);
  });

  it('a listener removed with off / offDoor stops receiving', () => {
    const { inner, dc } = rig();
    const seen: string[] = [];
    const l: ConnectionListener = (e) => seen.push(e.type);
    dc.onDoor(l); dc.offDoor(l);
    inner.emit({ type: 'timeSync' });
    expect(seen).toEqual([]);
  });

  it('a throwing listener does not stop the others', () => {
    const { inner, dc, door } = rig();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    dc.onDoor(() => { throw new Error('x'); });
    inner.emit({ type: 'timeSync' });
    expect(types(door)).toEqual(['timeSync']);
  });

  it('sends from the non-owner are dropped with a warning; the owner\'s go through', () => {
    const { inner, dc } = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // the door owns: the engine view is the non-owner
    dc.sendMessage(opcodeBytes(0x1234));
    dc.sendCharacterLogOff();
    dc.disconnect();
    expect(inner.sent).toEqual([]);
    expect(inner.logOffs).toBe(0);
    expect(inner.disconnects).toBe(0);
    expect(warn).toHaveBeenCalledTimes(3);
    dc.door().sendMessage(opcodeBytes(0x1234));
    dc.door().sendCharacterLogOff();
    expect(inner.sent).toHaveLength(1);
    expect(inner.logOffs).toBe(1);

    // the engine owns: now the door view is the non-owner
    dc.connect('aerin', 'pw');
    warn.mockClear();
    dc.door().sendMessage(opcodeBytes(0x5678));
    dc.door().sendCharacterLogOff();
    dc.door().disconnect();
    dc.door().connect('other', 'pw');
    expect(inner.sent).toHaveLength(1);
    expect(inner.logOffs).toBe(1);
    expect(inner.disconnects).toBe(0);
    expect(inner.connects).toEqual([['aerin', 'pw']]);
    expect(warn).toHaveBeenCalledTimes(4);
    dc.sendMessage(opcodeBytes(0x5678));
    expect(inner.sent).toHaveLength(2);
  });

  it('configuration is never gated: the engine sets datIterations while the door owns, and both views see it', () => {
    const { inner, dc } = rig();
    dc.datIterations = { portal: 9, cell: 8, language: 7 };
    expect(inner.datIterations).toEqual({ portal: 9, cell: 8, language: 7 });
    expect(dc.door().datIterations).toEqual({ portal: 9, cell: 8, language: 7 });
    dc.door().datIterations = { portal: 1, cell: 1, language: 1 };
    expect(dc.datIterations).toEqual({ portal: 1, cell: 1, language: 1 });
  });

  it('the door view is usable wherever a HeadlessConnection is (compile-time shape check, tsc)', () => {
    const { dc } = rig();
    const h: HeadlessConnection = dc.door();
    expect(typeof h.connect).toBe('function');
  });
});

describe('DoorConnection: create patches the cached list', () => {
  it('a CharacterCreate Ok appends the new character; a later replay includes it', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner, LIST_1);
    const created = vi.fn();
    dc.onDoor((e) => { if (e.type === 'characterCreateResponse') created(e.data); });
    inner.emit({ type: 'characterCreateResponse', data: { responseCode: 1, characterGuid: NEWBIE, characterName: 'Newbie' } });
    expect(created).toHaveBeenCalledOnce();

    dc.connect('aerin', 'pw');
    await tick();
    const list = parseCharacterList(engine.find((e) => e.type === 'characterList')!.data as Uint8Array);
    expect(list.characters).toEqual([...LIST_1, { id: NEWBIE, name: 'Newbie', deleteTime: 0 }]);
    expect(list.accountName).toBe('aerin');
    expect(list.slotCount).toBe(11);
  });

  it('a create that failed, or repeated, or arrived before any list, changes nothing', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    inner.emit({ type: 'connected' });
    inner.emit({ type: 'characterCreateResponse', data: { responseCode: 1, characterGuid: NEWBIE, characterName: 'Early' } });
    inner.emit({ type: 'characterList', data: aceCharacterList(LIST_1) });
    inner.emit({ type: 'characterCreateResponse', data: { responseCode: 3 } }); // NameInUse
    inner.emit({ type: 'characterCreateResponse', data: { responseCode: 1, characterGuid: AERIN, characterName: 'Aerin' } }); // already listed
    dc.connect('aerin', 'pw');
    await tick();
    expect(parseCharacterList(engine.find((e) => e.type === 'characterList')!.data as Uint8Array).characters).toEqual(LIST_1);
  });

  it('a new CharacterList replaces the cache (a create followed by the server\'s own list does not double up)', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner, LIST_1);
    inner.emit({ type: 'characterCreateResponse', data: { responseCode: 1, characterGuid: NEWBIE, characterName: 'Newbie' } });
    inner.emit({ type: 'characterList', data: aceCharacterList(LIST_3) });
    dc.connect('aerin', 'pw');
    await tick();
    expect(parseCharacterList(engine.find((e) => e.type === 'characterList')!.data as Uint8Array).characters).toEqual(LIST_3);
  });
});

describe('DoorConnection: handing the session back', () => {
  it('releaseToDoor({keep:true}) keeps the session; the post-logoff CharacterList goes to the door and replaces the cache', async () => {
    const { inner, dc, door, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner, LIST_1);
    dc.connect('aerin', 'pw');
    await tick();
    inner.emit({ type: 'playerCreate' }); // in the world
    expect(dc.session.atCharacterSelect).toBe(false);
    dc.sendCharacterLogOff();
    expect(inner.logOffs).toBe(1);

    engine.length = 0; door.length = 0;
    dc.releaseToDoor({ keep: true });
    expect(dc.owner).toBe('door');
    expect(inner.disconnects).toBe(0);
    expect(dc.session.live).toBe(true);

    inner.emit({ type: 'characterList', data: aceCharacterList(LIST_3) });
    expect(types(door)).toEqual(['characterList']);
    expect(engine).toEqual([]);
    expect(dc.session.atCharacterSelect).toBe(true);

    dc.connect('aerin', 'pw'); // a second Play adopts the new list
    await tick();
    expect(inner.connects).toHaveLength(1);
    expect(parseCharacterList(engine.find((e) => e.type === 'characterList')!.data as Uint8Array).characters).toEqual(LIST_3);
  });

  it('releaseToDoor({keep:false}) calls inner.disconnect and ends the session', () => {
    const { inner, dc } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'pw');
    dc.releaseToDoor({ keep: false });
    expect(inner.disconnects).toBe(1);
    expect(dc.owner).toBe('door');
    expect(dc.session).toMatchObject({ live: false, pastLogin: false, atCharacterSelect: false });
    expect(dc.canAdopt('aerin', 'pw')).toBe(false);
  });

  it('releasing before the replay fires cancels it; the held live events go to the door', async () => {
    const { inner, dc, door, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    door.length = 0;
    dc.connect('aerin', 'pw');
    inner.emit({ type: 'message', data: { opcode: 1 } });
    dc.releaseToDoor({ keep: true });
    await tick();
    expect(types(engine)).toEqual(['disconnected']); // none of the login was replayed; only its leave's end (S5: also on keep)
    expect(types(door)).toEqual(['message']);
  });

  it('a disconnect() from the owner ends the session at once, without waiting for the socket\'s own close report', () => {
    const { inner, dc } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.door().disconnect();
    expect(inner.disconnects).toBe(1);
    expect(dc.canAdopt('aerin', 'pw')).toBe(false);
    expect(dc.session).toMatchObject({ live: false, pastLogin: false, atCharacterSelect: false });
  });

  it('the late deliberate \'disconnected\' that follows our own disconnect() reaches the current owner and leaves the state clean', () => {
    const { inner, dc, door, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'pw');
    dc.releaseToDoor({ keep: false }); // engine gave up: the session ends, the door owns again
    door.length = 0; engine.length = 0;
    inner.flushClose();
    expect(door).toEqual([{ type: 'disconnected', everOpened: true, deliberate: true }]);
    expect(engine).toEqual([]);
    expect(dc.session).toMatchObject({ live: false, pastLogin: false, atCharacterSelect: false });

    // and when the engine ends it with its own disconnect(), the engine hears it
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'pw');
    dc.disconnect();
    door.length = 0; engine.length = 0;
    inner.flushClose();
    expect(types(engine)).toEqual(['disconnected']);
    expect(door).toEqual([]);
  });

  it('a disconnected event clears the cache and marks the session not live', () => {
    const { inner, dc } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    expect(dc.canAdopt('aerin', 'pw')).toBe(true);
    inner.emit({ type: 'disconnected', deliberate: false });
    expect(dc.canAdopt('aerin', 'pw')).toBe(false);
    expect(dc.session).toMatchObject({ live: false, pastLogin: false, atCharacterSelect: false });
  });
});

describe('encodeCharacterList: the exact inverse of parseCharacterList', () => {
  const fixtures: Array<[string, FixtureChar[]]> = [['no characters', LIST_0], ['one character', LIST_1], ['several, one with a deleteTime', LIST_3]];

  for (const [label, chars] of fixtures) {
    it(`byte-identical round trip: ${label}`, () => {
      const bytes = aceCharacterList(chars);
      expect(encodeCharacterList(parseCharacterList(bytes))).toEqual(bytes);
    });
  }

  it('round trips every pad length of the name and account strings, and both flags', () => {
    const chars = ['A', 'Ab', 'Abc', 'Abcd', 'Abcde', '', 'M\u00fcller'].map((name, i) => ({ id: 100 + i, name, deleteTime: i }));
    for (const account of ['', 'a', 'ab', 'abc', 'abcd', 'abcde']) {
      for (const [turbine, throne] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const bytes = aceCharacterList(chars, account, 7, turbine, throne);
        expect(encodeCharacterList(parseCharacterList(bytes))).toEqual(bytes);
      }
    }
  });

  it('writes a deleteTime as its own u32 (parse sees it back)', () => {
    const list = parseCharacterList(encodeCharacterList({ characters: [{ id: 1, name: 'X', deleteTime: 0x01020304 }], slotCount: 5, accountName: 'q', useTurbineChat: true, hasThroneOfDestiny: false }));
    expect(list.characters[0].deleteTime).toBe(0x01020304);
    expect(list.useTurbineChat).toBe(true);
    expect(list.hasThroneOfDestiny).toBe(false);
  });
});

describe('DoorConnection: what leaves character select', () => {
  /** A door session at character select; returns the rig. */
  function atSelect() {
    const r = rig();
    r.dc.door().connect('aerin', 'pw');
    loginUpToSelect(r.inner);
    expect(r.dc.session.atCharacterSelect).toBe(true);
    return r;
  }

  for (const [name, op] of [
    ['CharacterEnterWorldRequest (0xF7C8)', GameMessageOpcode.CharacterEnterWorldRequest],
    ['CharacterEnterWorld (0xF657)', GameMessageOpcode.CharacterEnterWorld],
    ['CharacterLogOff (0xF653)', GameMessageOpcode.CharacterLogOff],
  ] as const) {
    it(`sending ${name} leaves character select`, () => {
      const { dc, inner } = atSelect();
      dc.door().sendMessage(opcodeBytes(op));
      expect(dc.session.atCharacterSelect).toBe(false);
      expect(inner.sent).toHaveLength(1);
    });
  }

  it('an unrelated opcode does not leave character select', () => {
    const { dc } = atSelect();
    dc.door().sendMessage(opcodeBytes(0x1234));
    expect(dc.session.atCharacterSelect).toBe(true);
  });

  it('the opcode is read at the array\'s own byteOffset, not the start of its buffer', () => {
    const { dc, inner } = atSelect();
    const buf = new Uint8Array(12); // the first u32 of the BUFFER is 0: not an opcode
    buf.set(opcodeBytes(GameMessageOpcode.CharacterEnterWorld), 4);
    dc.door().sendMessage(buf.subarray(4, 8));
    expect(dc.session.atCharacterSelect).toBe(false);
    expect(inner.sent).toHaveLength(1);
  });

  it('a send shorter than an opcode is passed on and does not throw', () => {
    const { dc, inner } = atSelect();
    dc.door().sendMessage(Uint8Array.from([1, 2]));
    expect(dc.session.atCharacterSelect).toBe(true);
    expect(inner.sent).toHaveLength(1);
  });

  it('the enterWorldReady event leaves character select', () => {
    const { dc, inner } = atSelect();
    inner.emit({ type: 'enterWorldReady' });
    expect(dc.session.atCharacterSelect).toBe(false);
  });

  it('sendCharacterLogOff() leaves character select', () => {
    const { dc, inner } = atSelect();
    dc.door().sendCharacterLogOff();
    expect(dc.session.atCharacterSelect).toBe(false);
    expect(inner.logOffs).toBe(1);
  });
});

describe('DoorConnection: the other gated calls', () => {
  it('requestRoutinesGrant, sendBridgeText and handover are dropped from the engine view while the door owns, and pass for the owner', () => {
    const { inner, dc } = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    dc.requestRoutinesGrant(); dc.sendBridgeText('x'); dc.handover();
    expect(inner.routinesRequests).toBe(0);
    expect(inner.bridgeTexts).toEqual([]);
    expect(inner.handovers).toBe(0);
    expect(warn).toHaveBeenCalledTimes(3);

    dc.connect('aerin', 'pw'); // the engine owns
    dc.requestRoutinesGrant(); dc.sendBridgeText('x'); dc.handover();
    expect(inner.routinesRequests).toBe(1);
    expect(inner.bridgeTexts).toEqual(['x']);
    expect(inner.handovers).toBe(1);
    expect(warn).toHaveBeenCalledTimes(3);
  });
});

describe('DoorConnection: a stale replay window does not leak (review F1)', () => {
  it('events held for a replay that a forwarded connect cancelled never reach the door later', async () => {
    const { inner, dc, door, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'pw'); // adopt: the replay is pending
    inner.emit({ type: 'timeSync', data: 77 }); // held behind it
    dc.connect('aerin', 'OTHERPW'); // before the macrotask: a different password forwards a fresh login
    expect(inner.connects).toHaveLength(2);
    await tick();
    expect(engine).toEqual([]); // the cancelled replay delivered nothing
    inner.emit({ type: 'connected' });
    inner.emit({ type: 'characterList', data: aceCharacterList(LIST_1) });
    door.length = 0;
    dc.releaseToDoor({ keep: true });
    expect(door).toEqual([]);
  });

  it('adopting twice before the first replay fires does not deliver the first window\'s events after the second replay', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'pw');
    inner.emit({ type: 'timeSync', data: 1 });
    dc.connect('aerin', 'pw');
    await tick();
    expect(types(engine)).toEqual([...REPLAY_EVENT_ORDER]);
  });
});

describe('DoorConnection: adoption is for the same world (review F2)', () => {
  it('a changed bridge URL is not adopted: a fresh login on the new URL', () => {
    const { inner, dc } = rig();
    inner.setUrl('ws://a');
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    expect(dc.canAdopt('aerin', 'pw')).toBe(true);
    inner.setUrl('ws://b'); // the engine points the connection at another world before it connects
    expect(dc.canAdopt('aerin', 'pw')).toBe(false);
    dc.connect('aerin', 'pw');
    expect(inner.connects).toHaveLength(2);
    expect(inner.bridgeUrl).toBe('ws://b');
  });

  it('the same URL set again is still adopted', () => {
    const { inner, dc } = rig();
    inner.setUrl('ws://a');
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    inner.setUrl('ws://a');
    dc.connect('aerin', 'pw');
    expect(inner.connects).toHaveLength(1);
  });

  it('after a forwarded login on the new URL, the session is adoptable on that URL only', () => {
    const { inner, dc } = rig();
    inner.setUrl('ws://a');
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    inner.setUrl('ws://b');
    dc.connect('aerin', 'pw');
    loginUpToSelect(inner);
    expect(dc.canAdopt('aerin', 'pw')).toBe(true);
    inner.setUrl('ws://a');
    expect(dc.canAdopt('aerin', 'pw')).toBe(false);
  });
});

describe('DoorConnection: a forwarded connect over a live session ends it first (review F3)', () => {
  it('disconnects the old session before connecting the new one, in that order', () => {
    const { inner, dc } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'OTHERPW');
    expect(inner.calls).toEqual(['connect', 'disconnect', 'connect']);
  });

  it('the old socket\'s close, reported after the new connect, is not reported (the real connection swallows it): no stray disconnected', () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('talmor', 'pw');
    inner.flushClose(); // nothing pending: connect() replaced the socket
    expect(engine).toEqual([]);
  });

  it('a first connect, and a connect after the session died, do not disconnect', () => {
    const { inner, dc } = rig();
    dc.connect('aerin', 'pw');
    expect(inner.calls).toEqual(['connect']);
    inner.emit({ type: 'connected' });
    inner.emit({ type: 'disconnected' });
    dc.connect('aerin', 'pw');
    expect(inner.calls).toEqual(['connect', 'connect']);
  });

  it('a different world (URL change) over a live session also disconnects first', () => {
    const { inner, dc } = rig();
    inner.setUrl('ws://a');
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    inner.setUrl('ws://b');
    dc.connect('aerin', 'pw');
    expect(inner.calls).toEqual(['connect', 'disconnect', 'connect']);
  });
});

describe('DoorConnection: disconnected during the replay window (review F6)', () => {
  it('cancels the replay: the engine gets the disconnect and nothing of the login', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'pw');
    inner.emit({ type: 'disconnected', deliberate: false });
    expect(types(engine)).toEqual(['disconnected']);
    await tick();
    expect(types(engine)).toEqual(['disconnected']);
    expect(dc.session).toMatchObject({ live: false, pastLogin: false, atCharacterSelect: false });
  });

  it('a listener that throws during the replay does not stop the rest of the replay or the held events', async () => {
    const { inner, dc, engine } = rig();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.on(() => { throw new Error('boom'); });
    dc.connect('aerin', 'pw');
    inner.emit({ type: 'timeSync', data: 1 });
    await tick();
    expect(types(engine)).toEqual([...REPLAY_EVENT_ORDER, 'timeSync']);
  });
});

describe('DoorConnection.dispose (review F7)', () => {
  it('detaches from the wrapped connection: later inner events reach neither channel', async () => {
    const { inner, dc, door, engine } = rig();
    expect(inner.listeners).toHaveLength(1);
    dc.dispose();
    expect(inner.listeners).toHaveLength(0);
    inner.emit({ type: 'timeSync' });
    expect(door).toEqual([]);
    expect(engine).toEqual([]);
  });

  it('drops a pending replay', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'pw');
    dc.dispose();
    await tick();
    expect(engine).toEqual([]);
  });
});

// -- S4: what the engine really presents to canAdopt --------------------------------------------------------------

/** The page's real trace tag (PreworldReporter.tagUrl, the function main.ts calls on its URL), without building a reporter. */
const tagged = (url: string, trace = 'a1b2c3d4e5f60718'): string => PreworldReporter.prototype.tagUrl.call({ trace }, url) as string;
/** The engine's login profile for the DreamWeave world, exactly as main.ts builds it: loginCase.profile(activeEra.login) after useLauncherLogin's reset. */
function engineProfile(): LoginProfile {
  const era = eraProfile(EOR_ERA_ID)!;
  const loginCase = new LoginCaseFallback(passwordCaseFor(era.login, dreamweaveWorld().emu));
  return loginCase.profile(era.login);
}
const RELAY = 'wss://play.acdreamweave.com/relay';

describe('DoorConnection: the URL compare ignores the page\'s trace tag (S4)', () => {
  it('the engine\'s tagged URL (the real PreworldReporter.tagUrl output) adopts a session the door started on the untagged one', async () => {
    const { inner, dc, engine } = rig({ doorProfile: EOR_LOGIN_PROFILE });
    inner.setUrl(RELAY);
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    const url = tagged(RELAY);
    expect(url).not.toBe(RELAY); // the tag really is on it
    expect(url).toContain('trace=a1b2c3d4e5f60718');
    dc.setUrl(url); // main.ts: aceConnection.setUrl(preworldReporter?.tagUrl(connectUrl) ?? connectUrl)
    expect(dc.canAdopt('aerin', 'pw')).toBe(true);
    dc.connect('aerin', 'pw');
    await tick();
    expect(inner.connects).toHaveLength(1);
    expect(types(engine)).toEqual([...REPLAY_EVENT_ORDER]);
  });

  it('a different world is still refused: another path, another host, another query value (only `trace` is ignored)', () => {
    for (const other of ['wss://play.acdreamweave.com/other', 'wss://web-stage.acdreamweave.com/relay', `${RELAY}?server=7`]) {
      const { inner, dc } = rig();
      inner.setUrl(RELAY);
      dc.door().connect('aerin', 'pw');
      loginUpToSelect(inner);
      dc.setUrl(tagged(other));
      expect(dc.canAdopt('aerin', 'pw')).toBe(false);
    }
  });

  it('urlWithoutTrace: removes only trace, keeps the other parameters, and leaves unparseable text alone', () => {
    expect(urlWithoutTrace(`${RELAY}?server=7&trace=abc`)).toBe(`${RELAY}?server=7`);
    expect(urlWithoutTrace(RELAY)).toBe(RELAY);
    expect(urlWithoutTrace('not a url')).toBe('not a url');
  });
});

describe('DoorConnection: the login profile (S4)', () => {
  it('the DreamWeave engine\'s profile (era login + the world\'s password case) adopts the door\'s EOR_LOGIN_PROFILE session', async () => {
    const { inner, dc, engine } = rig({ doorProfile: EOR_LOGIN_PROFILE });
    dc.door().connect('Aerin', 'Pw-MiXed');
    loginUpToSelect(inner);
    const mine = engineProfile();
    expect(mine).toEqual({ ...EOR_LOGIN_PROFILE, passwordCase: 'verbatim' }); // the one difference is the explicit case; the wire is the same
    dc.loginProfile = mine; // main.ts syncLoginProfile
    expect(dc.canAdopt('aerin', 'Pw-MiXed')).toBe(true);
    dc.connect('aerin', 'Pw-MiXed');
    await tick();
    expect(inner.connects).toHaveLength(1);
    expect(types(engine)).toEqual([...REPLAY_EVENT_ORDER]);
  });

  it('a profile that changes what goes on the wire is not adopted: another era\'s client version, auth style or protocol', () => {
    const base = eraProfile(EOR_ERA_ID)!.login;
    const other = Object.values(ERA_PROFILES).find((e) => e.login.clientVersion !== base.clientVersion)!;
    expect(other).toBeDefined();
    for (const p of [{ ...base, clientVersion: other.login.clientVersion }, { ...base, authStyle: 'account-colon-password' as const }, { ...base, protocol: 'ac1999' as const }]) {
      const { inner, dc } = rig({ doorProfile: EOR_LOGIN_PROFILE });
      dc.door().connect('aerin', 'pw');
      loginUpToSelect(inner);
      dc.loginProfile = p;
      expect(dc.canAdopt('aerin', 'pw')).toBe(false);
      dc.connect('aerin', 'pw');
      expect(inner.connects).toHaveLength(2); // a fresh login with the engine's profile
    }
  });

  it('a lowercased password case is compared on the wire: the same bytes adopt, different bytes do not', () => {
    const { inner, dc } = rig({ doorProfile: EOR_LOGIN_PROFILE });
    dc.door().connect('aerin', 'secret');
    loginUpToSelect(inner);
    dc.loginProfile = { ...EOR_LOGIN_PROFILE, passwordCase: 'lower' };
    expect(dc.canAdopt('aerin', 'SECRET')).toBe(true); // the engine would send 'secret' too
    const b = rig({ doorProfile: EOR_LOGIN_PROFILE });
    b.dc.door().connect('aerin', 'Secret');
    loginUpToSelect(b.inner);
    b.dc.loginProfile = { ...EOR_LOGIN_PROFILE, passwordCase: 'lower' };
    expect(b.dc.canAdopt('aerin', 'Secret')).toBe(false); // the session sent 'Secret', the engine would send 'secret'
  });

  it('the door logs in with its own profile whatever the engine set on the shared connection since', () => {
    const { inner, dc } = rig({ doorProfile: EOR_LOGIN_PROFILE });
    dc.loginProfile = { ...EOR_LOGIN_PROFILE, clientVersion: 'c118', passwordCase: 'lower' }; // the engine's last login
    dc.door().connect('aerin', 'Secret');
    expect(inner.loginProfile).toEqual(EOR_LOGIN_PROFILE);
    loginUpToSelect(inner);
    dc.loginProfile = engineProfile();
    expect(dc.canAdopt('aerin', 'Secret')).toBe(true);
  });
});

describe('DoorConnection: dispose, retry budget, and a late close (S4)', () => {
  it('canAdopt is false after dispose(), and connect forwards a fresh login', () => {
    const { inner, dc } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    expect(dc.canAdopt('aerin', 'pw')).toBe(true);
    dc.dispose();
    expect(dc.canAdopt('aerin', 'pw')).toBe(false);
    dc.connect('aerin', 'pw');
    expect(inner.connects).toHaveLength(2);
  });

  it('the engine\'s keepRetryBudget reaches the connection on a forwarded login (and is absent when not given)', () => {
    const { inner, dc } = rig();
    dc.connect('aerin', 'pw', { keepRetryBudget: true });
    dc.connect('aerin', 'pw');
    expect(inner.connectOpts).toEqual([{ keepRetryBudget: true }, undefined]);
  });

  it('a late close of the OLD socket between a forwarded connect and the new socket\'s open is not a drop of the new login; a real one after it is', () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('talmor', 'pw'); // a different account: forwarded over the live session
    engine.length = 0;
    inner.emit({ type: 'disconnected', everOpened: true, deliberate: false }); // the old socket's close, in flight when we connected
    expect(engine).toEqual([]);
    inner.emit({ type: 'connected' }); // the new socket
    inner.emit({ type: 'disconnected', everOpened: true, deliberate: false }); // now a real drop
    expect(types(engine)).toEqual(['connected', 'disconnected']);
    expect(dc.session.live).toBe(false);
  });

  it('a new socket that never opens still reports its own end (everOpened false) inside that window', () => {
    const { inner, dc, engine } = rig();
    dc.connect('aerin', 'pw');
    inner.emit({ type: 'disconnected', everOpened: false, deliberate: false });
    expect(types(engine)).toEqual(['disconnected']);
  });

  it('an adopted session that really dies is reported (the guard belongs to forwarded logins only)', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'pw');
    await tick();
    engine.length = 0;
    inner.emit({ type: 'disconnected', everOpened: true, deliberate: false });
    expect(types(engine)).toEqual(['disconnected']);
  });

  it('onRelease tells the door\'s session object about each release, with keep; unsubscribing stops it', () => {
    const { inner, dc } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    const seen: boolean[] = [];
    const off = dc.onRelease((o) => seen.push(o.keep));
    dc.connect('aerin', 'pw');
    dc.releaseToDoor({ keep: true });
    dc.releaseToDoor({ keep: false });
    off();
    dc.releaseToDoor({ keep: false });
    expect(seen).toEqual([true, false]);
  });
});

describe('DoorConnection: a leave still delivers the engine its own disconnected (S4 review 1)', () => {
  const adopted = async () => {
    const r = rig();
    r.dc.door().connect('aerin', 'pw');
    loginUpToSelect(r.inner);
    r.dc.connect('aerin', 'pw');
    await tick();
    r.engine.length = 0;
    r.door.length = 0;
    return r;
  };

  it('keep:false after an adoption: the engine gets exactly one deliberate disconnected, the door none from it, even when the real late close arrives too', async () => {
    const { inner, dc, door, engine } = await adopted();
    dc.releaseToDoor({ keep: false });
    expect(engine).toEqual([]); // not synchronous: it lands after the leave finishes
    await tick();
    expect(engine).toEqual([{ type: 'disconnected', everOpened: true, deliberate: true, endCause: 'local' }]);
    expect(door).toEqual([]);
    inner.flushClose(); // the connection's own late report: the door's now, never the engine's
    await tick();
    expect(engine).toHaveLength(1);
    expect(types(door)).toEqual(['disconnected']);
  });

  it('keep:true delivers the engine the same ONE deliberate disconnected (S5: its session is over, the socket stays up): nothing touches the wrapped connection', async () => {
    const { inner, dc, door, engine } = await adopted();
    dc.releaseToDoor({ keep: true });
    await tick();
    await tick();
    expect(engine).toEqual([{ type: 'disconnected', everOpened: true, deliberate: true, endCause: 'local' }]);
    expect(door).toEqual([]);
    expect(inner.disconnects).toBe(0);
    expect(dc.session.live).toBe(true);
  });

  it('the real ACE logoff order (CharacterList and ServerName right behind CharacterLogOff) with the engine leaving ON the logoff: the door channel gets the new list and name, the engine only its end, and the cache holds the post-logoff list', async () => {
    const { inner, dc, door, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner, LIST_1);
    dc.connect('aerin', 'pw');
    await tick();
    dc.sendMessage(opcodeBytes(GameMessageOpcode.CharacterEnterWorldRequest)); // the engine enters the world: past select
    expect(dc.session.atCharacterSelect).toBe(false);
    engine.length = 0;
    door.length = 0;
    // The engine's leave runs inside its handler of the logoff event, as main.ts's onCharacterLogOff does.
    dc.on((e) => { if (e.type === 'message') dc.releaseToDoor({ keep: true }); });
    inner.emit({ type: 'message', data: { opcode: GameMessageOpcode.CharacterLogOff } });
    inner.emit({ type: 'characterList', data: aceCharacterList(LIST_3) });
    inner.emit({ type: 'serverName', data: parseServerName(serverNamePayload('DreamWeave', 4, 200)) });
    expect(types(door)).toEqual(['characterList', 'serverName']); // the engine never consumes the list as a new login's
    expect(types(engine)).toEqual(['message']);
    await tick();
    expect(types(engine)).toEqual(['message', 'disconnected']);
    expect(dc.session).toMatchObject({ live: true, pastLogin: true, atCharacterSelect: true });
    expect(parseCharacterList(dc.cachedCharacterList()!).characters.map((c) => c.id)).toEqual(LIST_3.map((c) => c.id));
    // the next Play adopts that list
    engine.length = 0;
    expect(dc.canAdopt('aerin', 'pw')).toBe(true);
    dc.connect('aerin', 'pw');
    await tick();
    expect(types(engine)).toEqual([...REPLAY_EVENT_ORDER]);
    expect(parseCharacterList(engine.find((e) => e.type === 'characterList')!.data as Uint8Array).characters).toHaveLength(3);
    expect(inner.connects).toHaveLength(1);
  });

  it('the list that arrives BEFORE the engine\'s leave runs (the engine saw it first) is cached all the same, and the cache ends with the post-logoff list', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner, LIST_1);
    dc.connect('aerin', 'pw');
    await tick();
    dc.sendMessage(opcodeBytes(GameMessageOpcode.CharacterEnterWorldRequest));
    inner.emit({ type: 'message', data: { opcode: GameMessageOpcode.CharacterLogOff } });
    inner.emit({ type: 'characterList', data: aceCharacterList(LIST_3) }); // the engine still owns: it gets this one
    expect(types(engine)).toContain('characterList');
    expect(parseCharacterList(dc.cachedCharacterList()!).characters).toHaveLength(3);
    expect(dc.session.atCharacterSelect).toBe(true);
    dc.releaseToDoor({ keep: true });
    expect(parseCharacterList(dc.cachedCharacterList()!).characters).toHaveLength(3);
    expect(dc.canAdopt('aerin', 'pw')).toBe(true);
  });

  it('a session the engine already saw end (a real disconnected) is not ended a second time by a later leave', async () => {
    const { inner, dc, engine } = await adopted();
    inner.emit({ type: 'disconnected', everOpened: true, deliberate: false });
    expect(types(engine)).toEqual(['disconnected']);
    dc.releaseToDoor({ keep: false });
    await tick();
    expect(types(engine)).toEqual(['disconnected']);
  });

  it('a release while the door owns the session (nothing of the engine is open) delivers the engine nothing', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.releaseToDoor({ keep: false });
    await tick();
    expect(engine).toEqual([]);
  });

  it('the engine connecting again before the synthetic end lands is not told about the old session', async () => {
    const { dc, engine } = await adopted();
    dc.releaseToDoor({ keep: false });
    dc.connect('aerin', 'pw');
    await tick();
    await tick();
    expect(engine.filter((e) => e.type === 'disconnected')).toEqual([]);
  });
});

describe('DoorConnection: a forwarded login over a live session waits out the release window (S4 review 3)', () => {
  afterEach(() => { vi.useRealTimers(); });
  const WINDOW = 3000;

  it('live session, profile changed so it cannot be adopted: inner.disconnect now, inner.connect only after the window', () => {
    vi.useFakeTimers();
    const i = new FakeInner();
    const c = new DoorConnection(i as unknown as NetConnection, { releaseMs: WINDOW });
    c.door().connect('aerin', 'pw');
    loginUpToSelect(i);
    i.loginProfile = { ...EOR_LOGIN_PROFILE, clientVersion: '9999' };
    expect(c.canAdopt('aerin', 'pw')).toBe(false);
    c.connect('aerin', 'pw');
    expect(i.calls).toEqual(['connect', 'disconnect']);
    vi.advanceTimersByTime(WINDOW - 1);
    expect(i.calls).toEqual(['connect', 'disconnect']);
    vi.advanceTimersByTime(1);
    expect(i.calls).toEqual(['connect', 'disconnect', 'connect']);
    expect(i.connects[1]).toEqual(['aerin', 'pw']);
  });

  it('a resume after a real drop (nothing live) connects at once and keeps the retry budget', () => {
    vi.useFakeTimers();
    const i = new FakeInner();
    const c = new DoorConnection(i as unknown as NetConnection, { releaseMs: WINDOW });
    c.connect('aerin', 'pw');
    i.emit({ type: 'connected' });
    i.emit({ type: 'disconnected', everOpened: true, deliberate: false }); // the real drop: not live any more
    c.connect('aerin', 'pw', { keepRetryBudget: true });
    expect(i.calls).toEqual(['connect', 'connect']);
    expect(i.connectOpts[1]).toEqual({ keepRetryBudget: true });
  });

  it('a refused login (connected, then only an error, no characterList) leaves nothing for ACE to release: the next connect goes out at once', () => {
    vi.useFakeTimers();
    const i = new FakeInner();
    const c = new DoorConnection(i as unknown as NetConnection, { releaseMs: WINDOW });
    c.connect('aerin', 'pw');
    i.emit({ type: 'connected' });
    i.emit({ type: 'error', serverNetError: { stringId: 1, tableId: 2 } } as ConnectionEvent); // ClientConnection reports a refusal as 'error' only; `live` stays set
    expect(c.session.live).toBe(true);
    c.connect('aerin', 'pw2'); // the as-typed password retry
    expect(i.calls).toEqual(['connect', 'disconnect', 'connect']); // synchronously: no window
  });

  it('a first connect is never delayed', () => {
    vi.useFakeTimers();
    const i = new FakeInner();
    const c = new DoorConnection(i as unknown as NetConnection, { releaseMs: WINDOW });
    c.connect('aerin', 'pw');
    expect(i.calls).toEqual(['connect']);
  });

  it('a disconnect, a release or a dispose inside the window cancels the pending login; a newer connect replaces it', () => {
    vi.useFakeTimers();
    const mk = () => {
      const i = new FakeInner();
      const c = new DoorConnection(i as unknown as NetConnection, { releaseMs: WINDOW });
      c.door().connect('aerin', 'pw');
      loginUpToSelect(i);
      c.connect('aerin', 'OTHER'); // forwarded over the live session: waits
      return { i, c };
    };
    const a = mk(); a.c.disconnect(); vi.advanceTimersByTime(WINDOW * 2);
    expect(a.i.connects).toHaveLength(1);
    const b = mk(); b.c.releaseToDoor({ keep: true }); vi.advanceTimersByTime(WINDOW * 2);
    expect(b.i.connects).toHaveLength(1);
    const d = mk(); d.c.dispose(); vi.advanceTimersByTime(WINDOW * 2);
    expect(d.i.connects).toHaveLength(1);
    const e = mk(); e.c.connect('aerin', 'THIRD'); vi.advanceTimersByTime(WINDOW * 2);
    expect(e.i.connects.map((x) => x[1])).toEqual(['pw', 'THIRD']);
  });
});
