/**
 * DreamWeave fork, RynthLink: the message copy (dreamweave/rynthlink/tap.ts, design "Copying server messages", "The player's own
 * actions", "When the connection changes").
 *
 * Server messages are written with the real serializer and pushed through a real ClientConnection's own dispatch
 * (processMessage: deserializeMessage, then its events in its own order), so the copy is compared with the bytes a server
 * sent. The front door cases use the real DoorConnection around that connection.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BinaryWriter, ClientConnection, GameActionType, GameMessageOpcode, serializeDirectMessage, serializeGameAction, serializeGameEvent,
  type ConnectionEvent, type GameMessageGroup,
} from '@ac/network';
import { ChatMessageType } from '@ac/shared';
import { createRynthHub, rynthTap, tapConnection } from '../packages/renderer/src/dreamweave/rynthlink/tap.ts';
import type { TapSink } from '../packages/renderer/src/dreamweave/rynthlink/contracts.ts';
import { DoorConnection } from '../packages/renderer/src/dreamweave/frontdoor/doorConnection.ts';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.ts';

class FakeSocket {
  static readonly OPEN = 1;
  static last: FakeSocket;
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  constructor() { FakeSocket.last = this; }
  send(): void {}
  close(): void {}
}

beforeEach(() => {
  setEdition({ edition: 'dreamweave', features: { automation: false } });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  rynthTap.detach();
  resetEdition();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Call =
  | ['message', number[]]
  | ['time', number, number]
  | ['own', number, number[]]
  | ['ended'];

function recorder(): { calls: Call[]; sink: TapSink } {
  const calls: Call[] = [];
  return {
    calls,
    sink: {
      serverMessage: (b) => calls.push(['message', [...b]]),
      serverTime: (t, at) => calls.push(['time', t, at]),
      ownAction: (type, payload) => calls.push(['own', type, [...payload]]),
      sessionEnded: () => calls.push(['ended']),
    },
  };
}

/** A real connection whose own send is recorded instead of queued for a socket. */
function connection(): { conn: ClientConnection; wire: Uint8Array[] } {
  const conn = new ClientConnection('ws://fake');
  const wire: Uint8Array[] = [];
  conn.sendMessage = (bytes: Uint8Array) => { wire.push(bytes); };
  return { conn, wire };
}

/** The server sends `bytes`: the connection's own dispatch. */
const arrive = (conn: ClientConnection, bytes: Uint8Array): void => (conn as unknown as { processMessage(b: Uint8Array): void }).processMessage(bytes);
/** An event the connection raises itself (the socket opening or closing, the time sync header). */
const raise = (conn: ClientConnection, e: ConnectionEvent): void => (conn as unknown as { emit(e: ConnectionEvent): void }).emit(e);

function rig(o: { now?: () => number; log?: (line: string) => void } = {}) {
  const hub = createRynthHub(o);
  const r = recorder();
  hub.tap.attach(r.sink);
  const c = connection();
  hub.connect(c.conn, true);
  return { hub, ...r, ...c };
}

function words(...values: number[]): Uint8Array {
  const w = new BinaryWriter(values.length * 4);
  for (const v of values) w.writeUInt32(v);
  return w.toBuffer();
}
function chatLine(text: string, chatType: number): Uint8Array {
  const w = new BinaryWriter(64);
  w.writeString16(text);
  w.writeUInt32(chatType);
  return serializeDirectMessage(GameMessageOpcode.ServerMessage, w.toBuffer());
}
const action = (type: number, ...payload: number[]): Uint8Array => serializeGameAction(7, type as GameActionType, Uint8Array.from(payload));
const copied = (calls: Call[]): number[][] => calls.flatMap((c) => (c[0] === 'message' ? [c[1]] : []));

describe('the copy of server messages', () => {
  it('rebuilds every message once, byte for byte, in arrival order, whatever events of its own it has', () => {
    const { conn, calls } = rig();
    const name = new BinaryWriter(32);
    name.writeUInt32(3); name.writeUInt32(200); name.writeString16('DreamWeave');
    const sent = [
      chatLine('Aerin says, "hello"', ChatMessageType.Speech),
      serializeGameEvent(41, 0x0022, Uint8Array.of(1, 2, 3, 4, 5), 0x50000001), // a game event
      serializeGameEvent(42, 0x01c7, new Uint8Array(0), 0x50000001), // with no body
      serializeDirectMessage(GameMessageOpcode.ObjectCreate, Uint8Array.of(9, 8, 7, 6, 5)),
      serializeDirectMessage(0x1234abcd as GameMessageOpcode, Uint8Array.of(0xff, 0, 0xfe)), // an opcode nobody knows
      serializeDirectMessage(GameMessageOpcode.CharacterEnterWorldServerReady), // an empty payload
      serializeDirectMessage(GameMessageOpcode.PlayerCreate, words(0x50000001)),
      serializeDirectMessage(GameMessageOpcode.CharacterList, words(0, 0, 0, 11, 0, 1, 1)),
      serializeDirectMessage(GameMessageOpcode.ServerName, name.toBuffer()),
      serializeDirectMessage(GameMessageOpcode.CharacterError, words(5)),
      serializeDirectMessage(GameMessageOpcode.CharacterCreateResponse, words(2)),
      serializeDirectMessage(GameMessageOpcode.DDD_Interrogation, words(1, 2, 0)),
      serializeDirectMessage(GameMessageOpcode.DDD_BeginDDD, words(0, 0)),
      serializeDirectMessage(GameMessageOpcode.DDD_DataMessage, Uint8Array.of(...words(1, 1, 1, 1, 1), 0, ...words(0, 4))),
      serializeDirectMessage(GameMessageOpcode.DDD_EndDDD),
    ];
    for (const bytes of sent) arrive(conn, bytes);
    expect(copied(calls)).toEqual(sent.map((b) => [...b]));
    expect(calls).toHaveLength(sent.length); // nothing of the client's own answers came back as the player's
  });

  it('never copies a server chat line starting "[WEB] ", whatever its chat type', () => {
    const { conn, calls } = rig();
    const issued = '[WEB] Launch code: ABCD1234 (single use, expires in 60 seconds)';
    for (const type of [ChatMessageType.System, ChatMessageType.Broadcast, ChatMessageType.Magic, 0x1a, 9999]) arrive(conn, chatLine(issued, type));
    arrive(conn, chatLine('[WEB] ', ChatMessageType.System));
    arrive(conn, chatLine('[WEB] The website sign-in service is not available right now.', ChatMessageType.System));
    expect(calls).toEqual([]);
  });

  it('does not copy a code line whose declared length is shorter than the code', () => {
    const { conn, calls } = rig();
    const text = [...'[WEB] Launch code: ABCD1234 (single use, expires in 60 seconds)'].map((c) => c.charCodeAt(0));
    for (const declared of [0, 3, 5]) {
      arrive(conn, serializeDirectMessage(GameMessageOpcode.ServerMessage, Uint8Array.of(declared, 0, ...text, ...words(ChatMessageType.System))));
    }
    expect(calls).toEqual([]);
  });

  it('does not copy a chat line whose text it cannot read', () => {
    const { conn, calls } = rig();
    const whole = chatLine('[WEB] Launch code: ABCD1234 (single use, expires in 60 seconds)', ChatMessageType.System);
    arrive(conn, whole.slice(0, 20)); // the text cut short: its length says more than there is
    arrive(conn, chatLine('a longer ordinary line', ChatMessageType.System).slice(0, 12));
    arrive(conn, serializeDirectMessage(GameMessageOpcode.ServerMessage, Uint8Array.of(6))); // not even a length
    arrive(conn, serializeDirectMessage(GameMessageOpcode.ServerMessage));
    expect(calls).toEqual([]);
  });

  it('copies every other chat line', () => {
    const { conn, calls } = rig();
    const lines = ['[WEB]', '[WEB]no space', ' [WEB] not at the start', 'Aerin tells you, "[WEB] hi"', '', '[ISSUE] thanks'].map((t) => chatLine(t, ChatMessageType.System));
    for (const bytes of lines) arrive(conn, bytes);
    expect(copied(calls)).toEqual(lines.map((b) => [...b]));
  });

  it('turns a time sync into serverTime with the time it arrived, and the end of the connection into sessionEnded', () => {
    let at = 1000;
    const { conn, calls } = rig({ now: () => at });
    raise(conn, { type: 'connected' });
    raise(conn, { type: 'timeSync', data: 123456.5 });
    at = 2500;
    raise(conn, { type: 'timeSync', data: 123476.5 });
    raise(conn, { type: 'disconnected', everOpened: true });
    expect(calls).toEqual([['time', 123456.5, 1000], ['time', 123476.5, 2500], ['ended']]);
  });

  it('a new login on the same connection with no disconnected between ends the old session first', () => {
    const { conn, calls } = rig();
    const list = serializeDirectMessage(GameMessageOpcode.CharacterList, words(0, 0, 0, 11, 0, 1, 1));
    raise(conn, { type: 'connected' }); // the first login: nothing to end
    arrive(conn, list);
    raise(conn, { type: 'connected' });
    arrive(conn, list);
    expect(calls).toEqual([['message', [...list]], ['ended'], ['message', [...list]]]);
  });
});

describe("the player's own actions", () => {
  it('reports a game action after it was sent', () => {
    const hub = createRynthHub();
    const r = recorder();
    hub.tap.attach(r.sink);
    const conn = new ClientConnection('ws://fake');
    const order: string[] = [];
    conn.sendMessage = (bytes: Uint8Array, queue?: GameMessageGroup) => { order.push(`wire ${bytes.length} ${queue}`); };
    hub.tap.attach({ ...r.sink, ownAction: (t, p) => { order.push(`own ${t}`); r.sink.ownAction(t, p); } });
    hub.connect(conn, true);
    const framed = new Uint8Array(40);
    framed.set(action(0x0036, 1, 2, 3, 4), 5); // a view into a bigger buffer
    conn.sendMessage(framed.subarray(5, 5 + 16), 9 as GameMessageGroup);
    expect(order).toEqual(['wire 16 9', 'own 54']);
    expect(r.calls).toEqual([['own', 0x36, []]]);
  });

  it('leaves out movement, ping and login complete', () => {
    const { conn, calls, wire } = rig();
    for (const type of [0xf61b, 0xf61c, 0xf61e, 0xf661, 0xf752, 0xf753, 0xf7c9, 0x00a1, 0x01e9]) conn.sendMessage(action(type, 1));
    expect(calls).toEqual([]);
    expect(wire).toHaveLength(9);
  });

  it('reports the type only, never the contents, whatever the action', () => {
    const { conn, calls, wire } = rig();
    const written = [...'secret'].map((c) => c.charCodeAt(0));
    // use, talk, direct talk, tell, channel chat, emote, soul emote, inscription, book page, AFK message, message of the day
    const types = [0x0036, 0x0015, 0x0032, 0x005d, 0x0147, 0x01df, 0x01e1, 0x00bf, 0x00ab, 0x0010, 0x0254];
    for (const type of types) conn.sendMessage(action(type, ...written));
    expect(calls).toEqual(types.map((type) => ['own', type, []]));
    expect(wire.map((b) => [...b.subarray(12)])).toEqual(types.map(() => written)); // the server still gets all of it
  });

  it('reports nothing for a message that is not a whole game action', () => {
    const { conn, calls } = rig();
    conn.sendMessage(serializeDirectMessage(GameMessageOpcode.CharacterEnterWorldRequest, words(1, 2, 3)));
    conn.sendMessage(action(0x0036).slice(0, 11));
    expect(calls).toEqual([]);
  });

  it('a send that threw reports nothing and rethrows', () => {
    const hub = createRynthHub();
    const r = recorder();
    hub.tap.attach(r.sink);
    const conn = new ClientConnection('ws://fake');
    conn.sendMessage = () => { throw new Error('no socket'); };
    hub.connect(conn, true);
    expect(() => conn.sendMessage(action(0x0036, 1))).toThrow('no socket');
    expect(() => hub.tap.asRynth(() => conn.sendMessage(action(0x0036, 1)))).toThrow('no socket');
    expect(r.calls).toEqual([]);
  });

  it("asRynth returns what was sent inside it, in order, and reports none of it as the player's", () => {
    const { hub, conn, calls, wire } = rig();
    const out = hub.tap.asRynth(() => {
      conn.sendMessage(action(0x0036, 1));
      conn.sendMessage(action(0x004a, 2));
      conn.sendMessage(action(0xf61c)); // sent counts every action, the unreported ones too
      return 'done';
    });
    expect(out).toEqual({ value: 'done', sent: [0x36, 0x4a, 0xf61c] });
    expect(calls).toEqual([]);
    expect(wire).toHaveLength(3);
    conn.sendMessage(action(0x0036, 3));
    expect(calls).toEqual([['own', 0x36, []]]);
  });

  it('asRynth nests, and a throw inside leaves it as it was', () => {
    const { hub, conn, calls } = rig();
    let inner: number[] = [];
    const outer = hub.tap.asRynth(() => {
      conn.sendMessage(action(0x0035));
      inner = hub.tap.asRynth(() => conn.sendMessage(action(0x0036))).sent;
      expect(() => hub.tap.asRynth(() => { throw new Error('boom'); })).toThrow('boom');
      conn.sendMessage(action(0x0048));
    });
    expect(inner).toEqual([0x36]);
    expect(outer.sent).toEqual([0x35, 0x36, 0x48]);
    expect(calls).toEqual([]);
    expect(() => hub.tap.asRynth(() => { throw new Error('boom'); })).toThrow('boom');
    conn.sendMessage(action(0x0036, 1));
    expect(calls).toEqual([['own', 0x36, []]]);
  });

  it('counts a message the connection queued before its handshake once, as whoever sent it first', () => {
    vi.useFakeTimers();
    const hub = createRynthHub();
    const r = recorder();
    hub.tap.attach(r.sink);
    const conn = new ClientConnection('ws://fake');
    const sends = vi.spyOn(conn, 'sendMessage'); // calls through: the connection's own queue and flush
    hub.connect(conn, true);
    const typed = 'x'.repeat(8);
    const logIn = (): void => {
      conn.connect('aerin', typed);
      FakeSocket.last.readyState = FakeSocket.OPEN;
      FakeSocket.last.onopen?.();
    };
    const handshake = (): void => (conn as unknown as { handleConnectRequest(d: Uint8Array, at: number): void }).handleConnectRequest(new Uint8Array(32), 0);
    const own = () => r.calls.flatMap((c) => (c[0] === 'own' ? [c[1]] : []));

    logIn();
    const used = action(0x0036, 1);
    hub.tap.asRynth(() => conn.sendMessage(action(0x0035, 2)));
    conn.sendMessage(used);
    expect(own()).toEqual([0x36]);
    handshake();
    expect(sends).toHaveBeenCalledTimes(4); // both went through sendMessage a second time
    expect(own()).toEqual([0x36]);
    conn.sendMessage(used); // after the handshake the same array is a new action
    expect(own()).toEqual([0x36, 0x36]);

    logIn(); // a new socket over the live one
    conn.sendMessage(action(0x0048, 3));
    handshake();
    expect(own()).toEqual([0x36, 0x36, 0x48]);

    raise(conn, { type: 'disconnected', everOpened: true });
    logIn();
    const cast = action(0x004a, 4);
    conn.sendMessage(cast);
    raise(conn, { type: 'disconnected', everOpened: true }); // lost before the handshake: what was remembered goes with it
    logIn();
    conn.sendMessage(cast);
    handshake();
    expect(own()).toEqual([0x36, 0x36, 0x48, 0x4a, 0x4a]);
    conn.disconnect();
  });

  it('asRynth works with no sink attached', () => {
    const hub = createRynthHub();
    const { conn } = connection();
    hub.connect(conn, true);
    expect(hub.tap.asRynth(() => conn.sendMessage(action(0x0036))).sent).toEqual([0x36]);
  });
});

describe('the switch', () => {
  it('off: the connection comes back with no listener added and its own sendMessage', () => {
    const off: Array<[string, () => void, boolean | undefined]> = [
      ['a player build', () => {}, false],
      ["this bundle's default", () => {}, undefined],
      ['the upstream edition', () => setEdition({ edition: 'webac', features: { automation: true } }), true],
    ];
    for (const [what, arrange, build] of off) {
      arrange();
      const conn = new ClientConnection('ws://fake');
      const on = vi.spyOn(conn, 'on');
      const r = recorder();
      rynthTap.attach(r.sink);
      expect(tapConnection(conn, build), what).toBe(conn);
      expect(on, what).not.toHaveBeenCalled();
      expect(Object.hasOwn(conn, 'sendMessage'), what).toBe(false);
      expect(conn.sendMessage, what).toBe(ClientConnection.prototype.sendMessage);
      arrive(conn, chatLine('hello', ChatMessageType.System));
      expect(r.calls, what).toEqual([]);
    }
  });

  it('on: tapConnection feeds the one page-level rynthTap', () => {
    const r = recorder();
    rynthTap.attach(r.sink);
    const { conn } = connection();
    expect(tapConnection(conn, true)).toBe(conn);
    arrive(conn, chatLine('hello', ChatMessageType.System));
    conn.sendMessage(action(0x0036, 1));
    expect(r.calls.filter((c) => c[0] !== 'ended')).toEqual([['message', [...chatLine('hello', ChatMessageType.System)]], ['own', 0x36, []]]);
    rynthTap.detach();
    const before = r.calls.length;
    conn.sendMessage(action(0x0036, 1));
    expect(r.calls).toHaveLength(before);
  });

  it('tapping the same connection twice copies everything once', () => {
    const { hub, conn, calls } = rig();
    hub.connect(conn, true);
    arrive(conn, chatLine('hello', ChatMessageType.System));
    conn.sendMessage(action(0x0036, 1));
    expect(calls.map((c) => c[0])).toEqual(['message', 'own']);
  });
});

describe('through the front door', () => {
  it('copies each message once and reports sends from the door and, after adoption, from the engine', () => {
    vi.useFakeTimers();
    const hub = createRynthHub({ now: () => 0 });
    const r = recorder();
    hub.tap.attach(r.sink);
    const { conn, wire } = connection();
    hub.connect(conn, true); // where defaultMakeConnection taps: inside DoorConnection
    const door = new DoorConnection(conn);
    const engine: string[] = [];
    door.on((e) => engine.push(e.type));
    door.door().connect('aerin', 'pw');
    const list = serializeDirectMessage(GameMessageOpcode.CharacterList, words(0, 0, 0, 11, 0, 1, 1));
    raise(conn, { type: 'connected' });
    arrive(conn, list);
    door.door().sendMessage(action(0x00c8, 1));

    door.connect('aerin', 'pw'); // Play: the engine adopts the session
    vi.advanceTimersByTime(1); // the replay only: the fake socket's open timeout is far later
    expect(engine).toContain('characterList'); // replayed to the engine, not copied again
    door.sendMessage(action(0x0036, 2));
    door.door().sendMessage(action(0x0036, 3)); // dropped by the door: never sent, never reported

    expect(r.calls).toEqual([['message', [...list]], ['own', 0xc8, []], ['own', 0x36, []]]);
    expect(wire).toHaveLength(2);
  });
});

describe('two connections in a page', () => {
  const hello = chatLine('hello', ChatMessageType.System);
  const bye = chatLine('bye', ChatMessageType.System);

  it('the newer one takes over at its first event, after one sessionEnded for the older', () => {
    const { hub, conn: first, calls } = rig();
    raise(first, { type: 'connected' });
    const second = connection().conn;
    hub.connect(second, true);
    arrive(first, hello); // the newer one has said nothing yet
    expect(calls).toEqual([['message', [...hello]]]);
    raise(second, { type: 'connected' });
    arrive(second, bye);
    arrive(first, hello);
    raise(first, { type: 'timeSync', data: 1 });
    raise(first, { type: 'disconnected', everOpened: true });
    first.sendMessage(action(0x0036, 1));
    second.sendMessage(action(0x0036, 2));
    expect(calls).toEqual([['message', [...hello]], ['ended'], ['message', [...bye]], ['own', 0x36, []]]);
  });

  it('no extra sessionEnded when the older one had already ended', () => {
    const { hub, conn: first, calls } = rig();
    raise(first, { type: 'connected' });
    raise(first, { type: 'disconnected', everOpened: true });
    const second = connection().conn;
    hub.connect(second, true);
    raise(second, { type: 'connected' });
    arrive(second, bye);
    expect(calls).toEqual([['ended'], ['message', [...bye]]]);
  });
});

describe('a sink that throws', () => {
  it('breaks neither the client nor the copy, and is logged once per kind', () => {
    const lines: string[] = [];
    const hub = createRynthHub({ log: (line) => lines.push(line) });
    const seen: string[] = [];
    const boom = (what: string) => () => { seen.push(what); throw new Error(`${what} broke`); };
    const thrownText = () => { seen.push('own'); throw 'own broke'; }; // not an Error
    hub.tap.attach({ serverMessage: boom('message'), serverTime: boom('time'), ownAction: thrownText, sessionEnded: boom('ended') });
    const { conn, wire } = connection();
    hub.connect(conn, true);
    const after: string[] = [];
    conn.on((e) => after.push(e.type));
    for (let i = 0; i < 2; i++) {
      arrive(conn, chatLine('hello', ChatMessageType.System));
      raise(conn, { type: 'timeSync', data: 1 });
      expect(() => conn.sendMessage(action(0x0036, 1))).not.toThrow();
      raise(conn, { type: 'disconnected', everOpened: true });
    }
    expect(seen).toEqual(['message', 'time', 'own', 'ended', 'message', 'time', 'own', 'ended']);
    expect(lines).toHaveLength(4);
    expect(lines).toContain('[AC:Rynth] the serverMessage sink threw: Error');
    expect(lines).toContain('[AC:Rynth] the ownAction sink threw: string');
    expect(lines.join('\n')).not.toContain('broke'); // the text could carry what a message held
    expect(after).toEqual(['message', 'timeSync', 'disconnected', 'message', 'timeSync', 'disconnected']);
    expect(wire).toHaveLength(2);
    expect(console.error).not.toHaveBeenCalled(); // nothing escaped into the connection's own listener guard
  });
});

describe("the door's own connection", () => {
  /** The real DoorSession and its default factory, in a bundle built with or without the agent test define. */
  async function signInAndSend(agentBuild: boolean): Promise<Call[]> {
    vi.resetModules();
    if (agentBuild) vi.stubGlobal('__DW_AGENT__', true);
    const edition = await import('../packages/renderer/src/dreamweave/edition.ts');
    edition.setEdition({ edition: 'dreamweave', features: { automation: false } });
    const tap = await import('../packages/renderer/src/dreamweave/rynthlink/tap.ts');
    const { DoorSession } = await import('../packages/renderer/src/dreamweave/frontdoor/doorSession.ts');
    const r = recorder();
    const session = new DoorSession({ win: null });
    const typed = 'x'.repeat(8); // any text: the socket never opens
    const result = session.signIn({ url: 'ws://fake', username: 'aerin', password: typed });
    await vi.waitFor(() => expect(session.connection).toBeTruthy());
    // After the connection is made: the page's RynthLink runtime (runtime.ts) takes the sink there, and this one replaces it.
    tap.rynthTap.attach(r.sink);
    session.connection!.door().sendMessage(action(0x0036, 1));
    session.signOut();
    await result;
    tap.rynthTap.detach();
    return r.calls.filter((c) => c[0] === 'own');
  }

  it('is tapped where it is made', async () => {
    expect(await signInAndSend(true)).toEqual([['own', 0x36, []]]);
  }, 30000);

  it('is left alone in a player build', async () => {
    expect(await signInAndSend(false)).toEqual([]);
  }, 30000);
});
