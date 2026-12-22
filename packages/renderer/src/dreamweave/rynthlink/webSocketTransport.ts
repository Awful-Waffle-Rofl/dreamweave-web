/**
 * The RynthLink transport over a WebSocket to the bridge on this computer, which forwards to rynth-host.
 *
 * The stream is the one TCP carries: `u32 length` (little-endian, counting type and body), `u8 type`, body.
 * A binary message received is a chunk of that stream, cut anywhere; a message sent is one whole frame.
 * Only 127.0.0.1 is ever dialled: the page hands Rynth the player's whole server stream.
 */
import { MAX_FRAME_BYTES } from './contracts.js';
import { pagePermission } from './permission.js';
import type { LinkTransport } from './transport.js';

export const RYNTH_BRIDGE_URL = 'ws://127.0.0.1:9191';

/** The part of a browser WebSocket used here. */
export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount: number;
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(data: Uint8Array): void;
  close(): void;
}

/** Long enough for a browser permission prompt to be noticed. */
const OPEN_TIMEOUT_MS = 10_000;
const OPEN = 1;
/** Frames kept with no handler. The byte limit alone lets millions of empty ones in. */
const KEPT_MAX_FRAMES = 1024;
/** Matched against the string as given, so no other spelling of a host and no user name gets through. */
const LOOPBACK = /^ws:\/\/127\.0\.0\.1(:\d+)?(\/|$)/;

/** Cuts the stream into frames. Each byte is copied once, into the frame it belongs to. */
class FrameReader {
  private readonly prefix = new Uint8Array(5); // length and type
  private prefixFill = 0;
  private body: Uint8Array | null = null;
  private bodyFill = 0;

  /** Returns why the stream cannot be read further, or null. */
  push(chunk: Uint8Array, frame: (type: number, body: Uint8Array) => void): string | null {
    let at = 0;
    while (at < chunk.length) {
      if (this.body === null) {
        // The length is judged as soon as its four bytes are in, before the type byte.
        const want = this.prefixFill < 4 ? 4 : 5;
        const n = Math.min(want - this.prefixFill, chunk.length - at);
        this.prefix.set(chunk.subarray(at, at + n), this.prefixFill);
        this.prefixFill += n;
        at += n;
        if (this.prefixFill < want) break;
        const length = new DataView(this.prefix.buffer).getUint32(0, true);
        if (length === 0 || length > MAX_FRAME_BYTES) return `bad frame length ${length}`;
        if (want === 4) continue;
        this.body = new Uint8Array(length - 1);
        this.bodyFill = 0;
      }
      const n = Math.min(this.body.length - this.bodyFill, chunk.length - at);
      this.body.set(chunk.subarray(at, at + n), this.bodyFill);
      this.bodyFill += n;
      at += n;
      if (this.bodyFill < this.body.length) break;
      const body = this.body;
      this.body = null;
      this.prefixFill = 0;
      frame(this.prefix[4], body);
    }
    return null;
  }
}

class WebSocketTransport implements LinkTransport {
  private readonly reader = new FrameReader();
  /** Closed by either side: nothing more is read, sent or delivered. */
  private over = false;
  private closedByUs = false;
  private frameHandler: LinkTransport['onFrame'] = null;
  private closeHandler: LinkTransport['onClose'] = null;
  /** Frames not yet delivered. */
  private queue: Array<{ type: number; body: Uint8Array }> = [];
  private queuedBytes = 0;
  private delivering = false;
  /** A microtask is due to deliver the queue: a new frame waits its turn behind it. */
  private scheduled = false;
  /** Why the other side closed, while there was no onClose to tell. */
  private untold: string | null = null;

  constructor(private readonly socket: WebSocketLike, private readonly log: (line: string) => void) {}

  get bufferedBytes(): number { return this.socket.bufferedAmount; }

  get onFrame(): LinkTransport['onFrame'] { return this.frameHandler; }
  set onFrame(handler: LinkTransport['onFrame']) {
    this.frameHandler = handler;
    // Not from inside the assignment, as with onClose: a LinkSession takes its handlers before it says HELLO.
    if (!handler || this.queue.length === 0 || this.scheduled || this.delivering) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.deliver();
    });
  }

  get onClose(): LinkTransport['onClose'] { return this.closeHandler; }
  set onClose(handler: LinkTransport['onClose']) {
    this.closeHandler = handler;
    // Not from inside the assignment: the caller may still be setting itself up.
    if (handler && this.untold !== null) queueMicrotask(() => this.tell());
  }

  send(type: number, body: Uint8Array): boolean {
    if (this.over || this.socket.readyState !== OPEN) return false;
    try {
      const frame = new Uint8Array(5 + body.length);
      new DataView(frame.buffer).setUint32(0, body.length + 1, true);
      frame[4] = type;
      frame.set(body, 5);
      this.socket.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.closedByUs = true;
    this.untold = null;
    this.shut();
  }

  /** A message from the socket. */
  receive(data: unknown): void {
    if (this.over) return;
    if (!(data instanceof ArrayBuffer)) {
      this.fail(typeof data === 'string' ? 'text message' : 'unreadable message');
      return;
    }
    const error = this.reader.push(new Uint8Array(data), (type, body) => this.take(type, body));
    if (error !== null) this.fail(error);
  }

  /** The link is over and it was not our close(). */
  fail(why: string): void {
    if (this.over) return;
    this.untold = why;
    this.shut();
    this.tell();
  }

  private shut(): void {
    this.queue = [];
    this.queuedBytes = 0;
    if (this.over) return;
    this.over = true;
    try { this.socket.close(); } catch { /* already gone */ }
  }

  private tell(): void {
    const why = this.untold;
    if (why === null || !this.closeHandler || this.closedByUs) return;
    this.untold = null;
    this.closeHandler(why);
  }

  private take(type: number, body: Uint8Array): void {
    if (this.over) return;
    this.queue.push({ type, body });
    this.queuedBytes += body.length + 1;
    this.deliver();
    if (!this.frameHandler && (this.queuedBytes > MAX_FRAME_BYTES || this.queue.length > KEPT_MAX_FRAMES)) {
      this.fail('too much received with no handler');
    }
  }

  private deliver(): void {
    if (this.delivering || this.scheduled) return;
    this.delivering = true;
    while (this.frameHandler && this.queue.length > 0) {
      const { type, body } = this.queue.shift()!;
      this.queuedBytes -= body.length + 1;
      try {
        this.frameHandler(type, body);
      } catch (error) {
        // The name only: a message or a stack can carry game text.
        const what = error instanceof Error ? error.name : typeof error;
        // A log that throws must not stop the delivery either.
        try { this.log(`rynthlink: a frame handler threw ${what}`); } catch { /* nowhere to say so */ }
      }
    }
    this.delivering = false;
  }
}

const named = (name: 'aborted' | 'bad-url' | 'refused' | 'timeout', message: string): Error => {
  const error = new Error(message);
  error.name = name;
  return error;
};

const afterDelay = (fn: () => void, ms: number): (() => void) => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};

export function openWebSocketTransport(o: {
  url?: string;
  make?: (url: string) => WebSocketLike;
  timeoutMs?: number;
  /** While true at the time limit, the attempt is left open for another one. By default: the browser is asking. */
  holdOpen?: () => boolean;
  schedule?: (fn: () => void, ms: number) => () => void;
  log?: (line: string) => void;
  /** Gives up an attempt that is still opening; an open transport is the caller's to close. */
  signal?: AbortSignal;
}): Promise<LinkTransport> {
  const {
    url = RYNTH_BRIDGE_URL,
    make = (u: string) => new WebSocket(u) as unknown as WebSocketLike,
    timeoutMs = OPEN_TIMEOUT_MS,
    holdOpen = () => pagePermission().state === 'prompt',
    schedule = afterDelay,
    log = (line: string) => console.warn(line),
    signal,
  } = o;
  return new Promise((resolve, reject) => {
    // canParse catches what the pattern lets by, such as a port out of range.
    if (!LOOPBACK.test(url) || !URL.canParse(url)) {
      reject(named('bad-url', 'rynthlink: only ws://127.0.0.1 is allowed'));
      return;
    }
    if (signal?.aborted) {
      reject(named('aborted', 'rynthlink: the connection was given up'));
      return;
    }
    let socket: WebSocketLike;
    try {
      socket = make(url);
    } catch {
      reject(named('refused', 'rynthlink: the connection was refused'));
      return;
    }
    const transport = new WebSocketTransport(socket, log);
    let settled = false;
    let cancel: (() => void) | null = null;
    const giveUp = (): void => abandon(named('aborted', 'rynthlink: the connection was given up'));
    const settle = (): void => {
      settled = true;
      cancel?.();
      signal?.removeEventListener('abort', giveUp);
    };
    const abandon = (error: Error): void => {
      if (settled) return;
      settle();
      transport.close();
      reject(error);
    };
    const lost = (why: string): void => {
      if (settled) transport.fail(why);
      else abandon(named('refused', 'rynthlink: the connection was refused'));
    };
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => {
      if (settled) return;
      settle();
      resolve(transport);
    };
    socket.onmessage = (e) => transport.receive(e.data);
    socket.onclose = () => lost('closed');
    socket.onerror = () => lost('socket error');
    const limit = (): void => {
      cancel = schedule(() => {
        // The browser's question is still up: the answer is the player's, and this socket waits for it.
        if (holdOpen()) limit();
        else abandon(named('timeout', 'rynthlink: the connection timed out'));
      }, timeoutMs);
    };
    limit();
    signal?.addEventListener('abort', giveUp);
  });
}
