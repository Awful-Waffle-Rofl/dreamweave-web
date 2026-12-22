/**
 * The WebSocket transport of the RynthLink client: how the byte stream is split out of binary messages, the
 * frame limit, how a socket opens and closes, and a LinkSession over it. No real sockets, no real delays.
 */
import { describe, expect, it } from 'vitest';
import { MAX_FRAME_BYTES } from '../packages/renderer/src/dreamweave/rynthlink/contracts.js';
import { LinkSession } from '../packages/renderer/src/dreamweave/rynthlink/session.js';
import type { LinkTransport } from '../packages/renderer/src/dreamweave/rynthlink/transport.js';
import {
  openWebSocketTransport, RYNTH_BRIDGE_URL, type WebSocketLike,
} from '../packages/renderer/src/dreamweave/rynthlink/webSocketTransport.js';

class FakeSocket implements WebSocketLike {
  binaryType = 'blob';
  readyState = 0;
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: Uint8Array[] = [];
  closeCalls = 0;
  failSends = false;
  onSend: ((data: Uint8Array) => void) | null = null;

  send(data: Uint8Array): void {
    if (this.failSends) throw new Error('send failed');
    this.sent.push(new Uint8Array(data));
    this.onSend?.(data);
  }
  close(): void { this.closeCalls++; this.readyState = 2; }

  open(): void { this.readyState = 1; this.onopen?.(); }
  /** A binary message, as binaryType 'arraybuffer' delivers it. */
  binary(bytes: Uint8Array): void { this.onmessage?.({ data: new Uint8Array(bytes).buffer }); }
  text(s: string): void { this.onmessage?.({ data: s }); }
  drop(): void { this.readyState = 3; this.onclose?.(); }
  error(): void { this.onerror?.(); }
}

/** A timer the test fires by hand. */
function fakeTimer() {
  const t = {
    fn: null as (() => void) | null,
    ms: 0,
    cancelled: false,
    schedule(fn: () => void, ms: number) {
      t.fn = fn;
      t.ms = ms;
      return () => { t.cancelled = true; };
    },
  };
  return t;
}

/** A frame as it is on the stream; `length` overrides the prefix. */
function frame(type: number, body: Uint8Array | number[] = [], length?: number): Uint8Array {
  const out = new Uint8Array(5 + body.length);
  new DataView(out.buffer).setUint32(0, length ?? body.length + 1, true);
  out[4] = type;
  out.set(body, 5);
  return out;
}

function join(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

async function opened() {
  const socket = new FakeSocket();
  const timer = fakeTimer();
  const logs: string[] = [];
  const pending = openWebSocketTransport({ make: () => socket, schedule: timer.schedule, log: (l) => { logs.push(l); } });
  socket.open();
  const transport = await pending;
  return { socket, timer, transport, logs };
}

/** Collects what a transport delivers. */
function listen(t: LinkTransport) {
  const frames: Array<[number, number[]]> = [];
  const closes: string[] = [];
  t.onFrame = (type, body) => { frames.push([type, [...body]]); };
  t.onClose = (why) => { closes.push(why); };
  return { frames, closes };
}

const THREE = join(frame(0x83, [1, 2, 3, 4, 5]), frame(0x92), frame(0x93, [9, 8, 7, 6]));
const THREE_OUT: Array<[number, number[]]> = [[0x83, [1, 2, 3, 4, 5]], [0x92, []], [0x93, [9, 8, 7, 6]]];

describe('receiving', () => {
  it('splits a three-frame stream cut at every byte position', async () => {
    for (let cut = 0; cut <= THREE.length; cut++) {
      const { socket, transport } = await opened();
      const got = listen(transport);
      socket.binary(THREE.subarray(0, cut));
      socket.binary(THREE.subarray(cut));
      expect(got.frames, `cut at ${cut}`).toEqual(THREE_OUT);
      expect(got.closes).toEqual([]);
    }
  });

  it('splits a stream that arrives one byte at a time', async () => {
    const { socket, transport } = await opened();
    const got = listen(transport);
    for (let i = 0; i < THREE.length; i++) socket.binary(THREE.subarray(i, i + 1));
    expect(got.frames).toEqual(THREE_OUT);
  });

  it('splits several frames in one message', async () => {
    const { socket, transport } = await opened();
    const got = listen(transport);
    socket.binary(join(THREE, THREE));
    expect(got.frames).toEqual([...THREE_OUT, ...THREE_OUT]);
    expect(socket.binaryType).toBe('arraybuffer');
  });

  it('hands out bodies that later messages do not touch', async () => {
    const { socket, transport } = await opened();
    const bodies: Uint8Array[] = [];
    transport.onFrame = (_type, body) => { bodies.push(body); };
    const data = frame(0x83, [1, 2, 3]).buffer;
    socket.onmessage?.({ data });
    new Uint8Array(data).fill(0);
    socket.binary(frame(0x83, [4, 5, 6]));
    expect(bodies.map((b) => [...b])).toEqual([[1, 2, 3], [4, 5, 6]]);
  });

  it('takes a frame of exactly the limit, in chunks', async () => {
    const { socket, transport } = await opened();
    const bodies: Uint8Array[] = [];
    const closes: string[] = [];
    transport.onFrame = (_type, body) => { bodies.push(body); };
    transport.onClose = (why) => { closes.push(why); };
    const body = new Uint8Array(MAX_FRAME_BYTES - 1);
    for (let i = 0; i < body.length; i += 4093) body[i] = i % 251;
    const stream = frame(0x83, body);
    for (let i = 0; i < stream.length; i += 65536) socket.binary(stream.subarray(i, i + 65536));
    expect(closes).toEqual([]);
    expect(bodies.length).toBe(1);
    expect(Buffer.from(bodies[0]).equals(Buffer.from(body))).toBe(true);
  });

  it.each([
    ['a length one byte over the limit', frame(0x83, [], MAX_FRAME_BYTES + 1)],
    ['a length of zero', frame(0x83, [], 0)],
  ])('closes on %s', async (_what, bad) => {
    const { socket, transport } = await opened();
    const got = listen(transport);
    socket.binary(join(frame(0x92), bad, frame(0x92)));
    expect(got.frames).toEqual([[0x92, []]]);
    expect(got.closes.length).toBe(1);
    expect(got.closes[0]).toContain('length');
    expect(socket.closeCalls).toBe(1);
    socket.binary(frame(0x92));
    socket.drop();
    expect(got.frames.length).toBe(1);
    expect(got.closes.length).toBe(1);
  });

  it('closes on a text message', async () => {
    const { socket, transport } = await opened();
    const got = listen(transport);
    socket.text('hello');
    expect(got.closes).toEqual(['text message']);
    expect(socket.closeCalls).toBe(1);
  });

  it('keeps frames that arrive before onFrame is set, in order', async () => {
    const { socket, transport } = await opened();
    socket.binary(THREE.subarray(0, THREE.length - 2));
    const got: number[] = [];
    transport.onFrame = (type) => { got.push(type); };
    expect(got).toEqual([]); // not from inside the assignment
    socket.binary(THREE.subarray(THREE.length - 2)); // arrives before the delivery, and waits behind it
    expect(got).toEqual([]);
    await Promise.resolve();
    expect(got).toEqual([0x83, 0x92, 0x93]);
    expect(transport.onFrame).not.toBeNull();
  });

  it.each([
    ['the transport is closed', (t: LinkTransport) => t.close()],
    ['the handler is cleared', (t: LinkTransport) => { t.onFrame = null; }],
  ])('delivers no kept frame when %s before the delivery', async (_what, act) => {
    const { socket, transport } = await opened();
    socket.binary(THREE);
    const got: number[] = [];
    transport.onFrame = (type) => { got.push(type); };
    act(transport);
    await Promise.resolve();
    expect(got).toEqual([]);
  });

  it('says HELLO first to a session given a transport with an ACK already kept', async () => {
    const { socket, transport } = await opened();
    const ack = new TextEncoder().encode(JSON.stringify({ protocol: 1, commandPrefixes: ['/ra'], features: [] }));
    socket.binary(frame(0x81, ack));
    const session = new LinkSession({
      now: () => 0, client: 'test', capabilities: [], accountOf: () => 'someone',
      onFrame: () => {}, onState: () => {}, log: () => {},
    });
    session.serverMessage(Uint8Array.of(0x58, 0xf6, 0, 0, 1));
    session.open(transport, '');
    await Promise.resolve();
    expect(socket.sent.map((m) => m[4])).toEqual([0x01, 0x02]);
    expect(session.state).toBe('linked');
  });

  it('keeps reading past a handler that throws, and logs the name of the error only', async () => {
    const { socket, transport, logs } = await opened();
    const got: number[] = [];
    const closes: string[] = [];
    transport.onClose = (why) => { closes.push(why); };
    transport.onFrame = (type) => {
      got.push(type);
      if (got.length === 1) throw new RangeError('secret game text');
    };
    const cut = THREE.length - 4; // two frames and three bytes of the third
    socket.binary(THREE.subarray(0, cut));
    socket.binary(THREE.subarray(cut));
    expect(got).toEqual([0x83, 0x92, 0x93]);
    expect(closes).toEqual([]);
    expect(logs).toEqual(['rynthlink: a frame handler threw RangeError']);
  });

  it('goes on delivering when the log throws too', async () => {
    const socket = new FakeSocket();
    const pending = openWebSocketTransport({ make: () => socket, schedule: fakeTimer().schedule, log: () => { throw new Error('no log'); } });
    socket.open();
    const transport = await pending;
    const got: number[] = [];
    transport.onFrame = (type) => {
      got.push(type);
      if (got.length === 1) throw new RangeError('x');
    };
    socket.binary(THREE);
    socket.binary(frame(0x92));
    expect(got).toEqual([0x83, 0x92, 0x93, 0x92]);
  });

  it('does not nest when a handler replaces onFrame and another frame arrives', async () => {
    const { socket, transport } = await opened();
    const got: string[] = [];
    let depth = 0;
    let deepest = 0;
    const second = (type: number) => {
      deepest = Math.max(deepest, ++depth);
      got.push(`second ${type}`);
      depth--;
    };
    transport.onFrame = (type) => {
      deepest = Math.max(deepest, ++depth);
      transport.onFrame = second;
      socket.binary(frame(0x93));
      got.push(`first ${type}`);
      depth--;
    };
    socket.binary(frame(0x92));
    expect(got).toEqual([`first ${0x92}`, `second ${0x93}`]);
    expect(deepest).toBe(1);
  });

  it('keeps 1024 frames and closes on the next, however small', async () => {
    const { socket, transport } = await opened();
    const closes: string[] = [];
    transport.onClose = (why) => { closes.push(why); };
    for (let i = 0; i < 1024; i++) socket.binary(frame(0x92));
    expect(closes).toEqual([]);
    socket.binary(frame(0x92));
    expect(closes).toEqual(['too much received with no handler']);
    socket.binary(frame(0x92));
    expect(closes.length).toBe(1);
  });

  it('closes on a message that is neither bytes nor text', async () => {
    const { socket, transport } = await opened();
    const got = listen(transport);
    socket.onmessage?.({ data: new Blob([new Uint8Array(frame(0x92))]) });
    expect(got.closes).toEqual(['unreadable message']);
    expect(got.frames).toEqual([]);
  });

  it('closes when more than one frame limit is kept with no handler', async () => {
    const { socket, transport } = await opened();
    const closes: string[] = [];
    transport.onClose = (why) => { closes.push(why); };
    const half = frame(0x83, new Uint8Array(MAX_FRAME_BYTES / 2 - 1));
    socket.binary(half);
    socket.binary(half);
    expect(closes).toEqual([]);
    socket.binary(frame(0x92));
    expect(closes.length).toBe(1);
    const got: number[] = [];
    transport.onFrame = (type) => { got.push(type); };
    expect(got).toEqual([]);
  });

  it('delivers nothing more once a handler closes the transport', async () => {
    const { socket, transport } = await opened();
    const got: number[] = [];
    transport.onFrame = (type) => { got.push(type); transport.close(); };
    socket.binary(THREE);
    expect(got).toEqual([0x83]);
  });
});

describe('sending', () => {
  it('sends one frame per message, length prefix included', async () => {
    const { socket, transport } = await opened();
    expect(transport.send(0x05, Uint8Array.of(7, 8))).toBe(true);
    expect(transport.send(0x07, new Uint8Array(0))).toBe(true);
    expect(socket.sent.map((m) => [...m])).toEqual([[3, 0, 0, 0, 0x05, 7, 8], [1, 0, 0, 0, 0x07]]);
  });

  it('returns false, never throwing, when the socket is not open or throws', async () => {
    const { socket, transport } = await opened();
    socket.failSends = true;
    expect(transport.send(0x05, new Uint8Array(0))).toBe(false);
    socket.failSends = false;
    socket.readyState = 2;
    expect(transport.send(0x05, new Uint8Array(0))).toBe(false);
    expect(socket.sent).toEqual([]);
  });

  it('returns false after close', async () => {
    const { socket, transport } = await opened();
    transport.close();
    socket.readyState = 1; // still draining as far as the socket says
    expect(transport.send(0x05, new Uint8Array(0))).toBe(false);
    expect(socket.sent).toEqual([]);
  });

  it('reports the socket bufferedAmount', async () => {
    const { socket, transport } = await opened();
    expect(transport.bufferedBytes).toBe(0);
    socket.bufferedAmount = 1234;
    expect(transport.bufferedBytes).toBe(1234);
  });
});

describe('closing', () => {
  it('is not closed by a timer that fires after it opened', async () => {
    const { socket, timer, transport } = await opened();
    timer.fn?.();
    expect(socket.closeCalls).toBe(0);
    expect(transport.send(0x05, new Uint8Array(0))).toBe(true);
  });

  it('fires onClose once when the other side closes', async () => {
    const { socket, transport } = await opened();
    const got = listen(transport);
    socket.error();
    socket.drop();
    socket.drop();
    socket.binary(frame(0x92));
    expect(got.closes.length).toBe(1);
    expect(got.frames).toEqual([]);
  });

  it('never fires onClose or delivers after our own close', async () => {
    const { socket, transport } = await opened();
    const got = listen(transport);
    transport.close();
    transport.close();
    socket.binary(frame(0x92));
    socket.error();
    socket.drop();
    expect(got).toEqual({ frames: [], closes: [] });
    expect(socket.closeCalls).toBe(1);
  });

  it('tells a handler set after the close, once', async () => {
    const { socket, transport } = await opened();
    socket.drop();
    const got = listen(transport);
    await Promise.resolve();
    transport.onClose = (why) => { got.closes.push(why); };
    await Promise.resolve();
    expect(got.closes.length).toBe(1);
  });

  it('does not tell a late handler after our own close', async () => {
    const { socket, transport } = await opened();
    socket.drop();
    const got = listen(transport);
    transport.close();
    await Promise.resolve();
    expect(got.closes).toEqual([]);
  });
});

describe('opening', () => {
  it('resolves when the socket opens, on the bridge address, and stops the timer', async () => {
    const socket = new FakeSocket();
    const timer = fakeTimer();
    const urls: string[] = [];
    const pending = openWebSocketTransport({ make: (u) => { urls.push(u); return socket; }, schedule: timer.schedule });
    socket.open();
    await expect(pending).resolves.toBeDefined();
    expect(urls).toEqual([RYNTH_BRIDGE_URL]);
    expect(RYNTH_BRIDGE_URL).toBe('ws://127.0.0.1:9191');
    expect(timer.ms).toBe(10_000);
    expect(timer.cancelled).toBe(true);
  });

  it.each([
    ['closes', (s: FakeSocket) => s.drop()],
    ['errors', (s: FakeSocket) => s.error()],
  ])('rejects as refused when the socket %s before opening', async (_what, act) => {
    const socket = new FakeSocket();
    const timer = fakeTimer();
    const pending = openWebSocketTransport({ make: () => socket, schedule: timer.schedule });
    act(socket);
    await expect(pending).rejects.toMatchObject({ name: 'refused' });
    expect(socket.closeCalls).toBe(1);
    expect(timer.cancelled).toBe(true);
  });

  it('rejects as refused when the socket cannot be made', async () => {
    const pending = openWebSocketTransport({ make: () => { throw new Error('blocked'); }, schedule: fakeTimer().schedule });
    await expect(pending).rejects.toMatchObject({ name: 'refused' });
  });

  it('rejects as timeout and closes the socket', async () => {
    const socket = new FakeSocket();
    const timer = fakeTimer();
    const pending = openWebSocketTransport({ make: () => socket, schedule: timer.schedule, timeoutMs: 250 });
    expect(timer.ms).toBe(250);
    timer.fn?.();
    socket.open();
    socket.drop();
    await expect(pending).rejects.toMatchObject({ name: 'timeout' });
    expect(socket.closeCalls).toBe(1);
  });

  it.each([
    'wss://127.0.0.1:9191',
    'http://127.0.0.1:9191',
    'ws://localhost:9191',
    'ws://127.0.0.1.example.com:9191',
    ['ws://user', ':pw', '@', '127.0.0.1:9191'].join(''),
    ['ws://127.0.0.1:9191', '@', 'example.com'].join(''),
    'ws://203.0.113.20:9191',
    'ws://[::1]:9191',
    'ws://127.0.0.1:99999',
    'not a url',
    '',
  ])('rejects %s before a socket is made', async (url) => {
    let made = 0;
    const pending = openWebSocketTransport({ url, make: () => { made++; return new FakeSocket(); }, schedule: fakeTimer().schedule });
    await expect(pending).rejects.toMatchObject({ name: 'bad-url' });
    expect(made).toBe(0);
  });
});

describe('giving up', () => {
  it('rejects as aborted, closes the socket and stops the timer', async () => {
    const socket = new FakeSocket();
    const timer = fakeTimer();
    const control = new AbortController();
    const pending = openWebSocketTransport({ make: () => socket, schedule: timer.schedule, signal: control.signal });
    control.abort();
    expect(socket.closeCalls).toBe(1);
    expect(timer.cancelled).toBe(true);
    socket.open();
    await expect(pending).rejects.toMatchObject({ name: 'aborted' });
  });

  it('makes no socket for a signal already aborted', async () => {
    const control = new AbortController();
    control.abort();
    let made = 0;
    const pending = openWebSocketTransport({ make: () => { made++; return new FakeSocket(); }, signal: control.signal, schedule: fakeTimer().schedule });
    await expect(pending).rejects.toMatchObject({ name: 'aborted' });
    expect(made).toBe(0);
  });

  it('leaves an open transport alone', async () => {
    const socket = new FakeSocket();
    const control = new AbortController();
    const pending = openWebSocketTransport({ make: () => socket, schedule: fakeTimer().schedule, signal: control.signal });
    socket.open();
    const transport = await pending;
    control.abort();
    expect(socket.closeCalls).toBe(0);
    expect(transport.send(0x05, new Uint8Array(0))).toBe(true);
  });
});

describe('a LinkSession over it', () => {
  it('says HELLO, takes a HELLO_ACK in odd chunks and passes frames both ways', async () => {
    const { socket, transport } = await opened();
    const received: Array<{ type: number; body: Uint8Array }> = [];
    const chunked = (stream: Uint8Array, sizes: number[]) => {
      for (let at = 0, i = 0; at < stream.length; i++) {
        const n = sizes[i % sizes.length];
        socket.binary(stream.subarray(at, at + n));
        at += n;
      }
    };
    // The peer reads the client's side as a stream too.
    let rx: Uint8Array = new Uint8Array(0);
    socket.onSend = (data) => {
      rx = join(rx, data);
      while (rx.length >= 4) {
        const length = new DataView(rx.buffer, rx.byteOffset).getUint32(0, true);
        if (rx.length < 4 + length) return;
        received.push({ type: rx[4], body: rx.slice(5, 4 + length) });
        rx = rx.slice(4 + length);
      }
    };

    const commands: unknown[] = [];
    const session = new LinkSession({
      now: () => 0,
      client: 'test',
      capabilities: [],
      accountOf: () => 'someone',
      onFrame: (f) => { commands.push(f); },
      onState: () => {},
      log: () => {},
    });
    const list = Uint8Array.of(0x58, 0xf6, 0, 0, 1);
    session.serverMessage(list);
    session.open(transport, '');
    expect(session.state).toBe('handshake');
    expect(received.map((r) => r.type)).toEqual([0x01]);
    expect(JSON.parse(new TextDecoder().decode(received[0].body))).toMatchObject({ protocol: 1, token: '', account: 'someone' });

    const ack = new TextEncoder().encode(JSON.stringify({ protocol: 1, commandPrefixes: ['/ra'], features: [] }));
    const print = frame(0x83, join(Uint8Array.of(0, 0, 0, 0), new TextEncoder().encode('hi')));
    chunked(join(frame(0x81, ack), print), [3, 1, 7, 2]);
    expect(session.state).toBe('linked');
    expect(session.commandPrefixes).toEqual(['/ra']);
    expect(received.map((r) => r.type)).toEqual([0x01, 0x02]);
    expect([...received[1].body]).toEqual([...list]);
    expect(commands).toEqual([{ kind: 'print', chatType: 0, text: 'hi' }]);

    socket.drop();
    expect(session.state).toBe('idle');
  });
});
