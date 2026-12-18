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
  type ConnectionEvent, type ConnectionListener, type NetConnection,
} from '@ac/network';
import type { HeadlessConnection } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import {
  DoorConnection, REPLAY_EVENT_ORDER, encodeCharacterList,
} from '../packages/renderer/src/dreamweave/frontdoor/doorConnection.js';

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
  loginProfile = EOR_LOGIN_PROFILE;
  isConnected = false;
  bridgeUrl = 'ws://fake';
  listeners: ConnectionListener[] = [];
  connects: Array<[string, string]> = [];
  disconnects = 0;
  sent: Uint8Array[] = [];
  logOffs = 0;
  setUrl(): void { /* not under test */ }
  connect(a: string, p: string): void { this.connects.push([a, p]); }
  disconnect(): void { this.disconnects++; }
  sendMessage(b: Uint8Array): void { this.sent.push(b); }
  sendCharacterLogOff(): void { this.logOffs++; }
  requestRoutinesGrant(): void { /* */ }
  sendBridgeText(): void { /* */ }
  handover(): void { /* */ }
  async checkHealth(): Promise<never> { throw new Error('not under test'); }
  getLinkStatus(): never { throw new Error('not under test'); }
  getPacketLossPercentage(): number { return 0; }
  getDiagnostics(): never { throw new Error('not under test'); }
  on(l: ConnectionListener): void { this.listeners.push(l); }
  off(l: ConnectionListener): void { this.listeners = this.listeners.filter((x) => x !== l); }
  emit(e: ConnectionEvent): void { for (const l of this.listeners.slice()) l(e); }
}

function rig() {
  const inner = new FakeInner();
  const dc = new DoorConnection(inner as unknown as NetConnection);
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
  inner.emit({ type: 'handshakeComplete' });
  inner.emit({ type: 'characterList', data: aceCharacterList(list, account) });
  inner.emit({ type: 'serverName', data: parseServerName(serverNamePayload('DreamWeave')) });
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const types = (es: ConnectionEvent[]) => es.map((e) => e.type);
const opcodeBytes = (op: number) => Uint8Array.from(u32(op));

describe('DoorConnection: replay on adoption', () => {
  it('REPLAY_EVENT_ORDER is exactly connected, serverReached, handshakeComplete, characterList, serverName', () => {
    expect([...REPLAY_EVENT_ORDER]).toEqual(['connected', 'serverReached', 'handshakeComplete', 'characterList', 'serverName']);
  });

  it('a live, same-account session at character select is replayed to the engine in order, with zero inner connects', async () => {
    const { inner, dc, door, engine } = rig();
    dc.door().connect('Aerin', 'pw');
    expect(inner.connects).toEqual([['Aerin', 'pw']]);
    loginUpToSelect(inner, LIST_3);
    expect(types(door)).toEqual(['connected', 'serverReached', 'handshakeComplete', 'characterList', 'serverName']);
    expect(engine).toEqual([]);

    dc.connect('Aerin', 'pw');
    expect(dc.owner).toBe('engine');
    expect(inner.connects).toHaveLength(1); // the door's login only
    expect(engine).toEqual([]); // nothing synchronously: the replay is a macrotask
    await tick();

    expect(inner.connects).toHaveLength(1);
    expect(types(engine)).toEqual([...REPLAY_EVENT_ORDER]);
    const list = parseCharacterList(engine[3].data as Uint8Array);
    expect(list.characters).toEqual(LIST_3);
    expect(list.accountName).toBe('aerin');
    expect(engine[4].data).toEqual(parseServerName(serverNamePayload('DreamWeave')));
    // the replayed list is byte-for-byte the one the server sent
    expect(engine[3].data).toEqual(aceCharacterList(LIST_3));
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
    expect(types(engine)).toHaveLength(5);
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

  it('replays the LAST serverName', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    inner.emit({ type: 'serverName', data: parseServerName(serverNamePayload('Renamed', 9, 10)) });
    dc.connect('aerin', 'pw');
    await tick();
    expect(engine[4].data).toMatchObject({ serverName: 'Renamed', currentConnections: 9 });
  });

  it('a live inner event that arrives between connect and the replay is delivered AFTER the replay', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'pw');
    inner.emit({ type: 'timeSync', data: 5 });
    expect(engine).toEqual([]);
    await tick();
    expect(types(engine)).toEqual([...REPLAY_EVENT_ORDER, 'timeSync']);
  });

  it('a replayed list is a copy: an engine listener that scribbles on it does not corrupt the cache', async () => {
    const { inner, dc, engine } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.connect('aerin', 'pw');
    await tick();
    (engine[3].data as Uint8Array).fill(0xee);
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
    inner.emit({ type: 'timeSync', data: 1 });
    dc.releaseToDoor({ keep: true });
    await tick();
    expect(engine).toEqual([]);
    expect(types(door)).toEqual(['timeSync']);
  });

  it('a disconnect() from the owner ends the session (the wrapped connection emits no event for its own disconnect)', () => {
    const { inner, dc } = rig();
    dc.door().connect('aerin', 'pw');
    loginUpToSelect(inner);
    dc.door().disconnect();
    expect(inner.disconnects).toBe(1);
    expect(dc.canAdopt('aerin', 'pw')).toBe(false);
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
    const chars = ['A', 'Ab', 'Abc', 'Abcd', 'Abcde', ''].map((name, i) => ({ id: 100 + i, name, deleteTime: i }));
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
