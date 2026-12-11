/**
 * tools/lib/bidi-page.ts against a fake WebDriver BiDi server (the `ws` package) that models the one Firefox behaviour the client exists to respect:
 * a dropped socket does NOT end the session, only `session.end` does (Firefox 162, Step 0 spike item (b)). The first describe block proves the fake
 * itself keeps the session wedged after a drop, so every "frees the session" assertion below is a real discrimination and not a fake that frees it anyway.
 *
 * The `session.end` paths (close, SIGINT, SIGTERM, uncaught throw, connect failure) are the tested core. A mutation proof removes each call and
 * requires its test to fail (see the PR). Signals are never raised for real: the client takes a `proc` seam, and these tests hand in an EventEmitter.
 */
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { WebSocket as WsClient, WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BidiClient, BidiClosedError, BidiCommandError, BidiGamePage, BidiPageError, BidiSessionBusyError, BidiTimeoutError, bidiSessionStatus, type ProcessLike, type WebSocketLike,
} from '../tools/lib/bidi-page.ts';
import { LONG_FRAME_OBSERVERS_JS } from '../tools/lib/perf-measure-lib.ts';
import type { PerfPage } from '../tools/lib/perf-scenario.ts';

type Msg = { id: number; method: string; params: any };
type Reply = { result?: unknown; error?: { error: string; message: string } } | undefined;
type Handler = (m: Msg, sock: ServerSocket) => Reply | Promise<Reply>;

/** A BiDi server with Firefox's single-session rule. A closed socket leaves `active` as it was. */
class FakeBidi {
  readonly received: Msg[] = [];
  readonly handlers = new Map<string, Handler>();
  readonly sockets = new Set<ServerSocket>();
  active = false;
  sessions = 0;
  private wss!: WebSocketServer;
  port = 0;

  static async start(): Promise<FakeBidi> {
    const f = new FakeBidi();
    f.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => f.wss.once('listening', () => r()));
    f.port = (f.wss.address() as { port: number }).port;
    f.wss.on('connection', (sock) => {
      f.sockets.add(sock);
      let owns = false; // this CONNECTION is attached to the session (Firefox: a fresh connection has session == null)
      sock.on('close', () => f.sockets.delete(sock));
      sock.on('message', async (raw) => {
        const m = JSON.parse(raw.toString()) as Msg;
        f.received.push(m);
        const custom = f.handlers.get(m.method);
        let out: Reply;
        if (custom) out = await custom(m, sock);
        else if (m.method === 'session.new') {
          if (f.active) out = { error: { error: 'session not created', message: 'Maximum number of active sessions' } };
          else { f.active = true; owns = true; f.sessions++; out = { result: { sessionId: `sess-${f.sessions}`, capabilities: { browserName: 'firefox', browserVersion: '162.0', platformName: 'windows' } } }; }
        } else if (m.method === 'session.end') {
          if (!owns) out = { error: { error: 'invalid session id', message: 'WebDriver session does not exist, or is not active' } };
          else { f.active = false; owns = false; out = { result: {} }; }
        } else if (m.method === 'session.status') out = { result: { ready: !f.active, message: f.active ? 'Session already started' : 'Session ready' } };
        else if (m.method === 'browsingContext.getTree') out = { result: { contexts: [{ context: 'ctx-1', url: 'about:blank', children: [], parent: null }] } };
        else if (m.method === 'browsingContext.create') out = { result: { context: 'ctx-new' } };
        else out = { result: {} };
        if (out === undefined) return; // the handler answered (or chose to stay silent)
        sock.send(JSON.stringify(out.error ? { type: 'error', id: m.id, ...out.error, stacktrace: '' } : { type: 'success', id: m.id, result: out.result }));
      });
    });
    return f;
  }
  get url(): string { return `ws://127.0.0.1:${this.port}/session`; }
  on(method: string, h: Handler): void { this.handlers.set(method, h); }
  methods(): string[] { return this.received.map((m) => m.method); }
  count(method: string): number { return this.received.filter((m) => m.method === method).length; }
  event(method: string, params: unknown): void { for (const s of this.sockets) s.send(JSON.stringify({ type: 'event', method, params })); }
  dropAllSockets(): void { for (const s of this.sockets) s.terminate(); }
  async stop(): Promise<void> { for (const s of this.sockets) s.terminate(); await new Promise<void>((r) => this.wss.close(() => r())); }
}

/**
 * The tests reach the fake server through the `ws` package's client, injected as the client's WebSocket factory: Node's global WebSocket is
 * experimental before Node 22 (CI runs Node 20) and a test must not depend on the runtime having one. One test below covers the default path.
 */
const WS = (url: string): WebSocketLike => new WsClient(url) as unknown as WebSocketLike;

class FakeProc extends EventEmitter {
  readonly exits: number[] = [];
  exit(code?: number): void { this.exits.push(code ?? 0); }
}
const asProc = (p: FakeProc): ProcessLike => p as unknown as ProcessLike;
const GUARD_EVENTS = ['SIGINT', 'SIGTERM', 'uncaughtException', 'exit'];

async function until(cond: () => boolean, ms = 3000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); }
}

let fake: FakeBidi;
const opened: BidiClient[] = [];
async function server(): Promise<FakeBidi> { fake = await FakeBidi.start(); return fake; }
afterEach(async () => {
  for (const c of opened.splice(0)) await c.end();
  await fake?.stop();
});
async function client(proc?: FakeProc, extra: Record<string, unknown> = {}): Promise<BidiClient> {
  const c = await BidiClient.connect(fake.url, { webSocket: WS, proc: proc ? asProc(proc) : undefined, ...extra });
  opened.push(c);
  return c;
}

describe('the fake server models Firefox: a dropped socket leaves the session wedged', () => {
  it('after a drop with no session.end, a new client is refused and session.status says not ready', async () => {
    await server();
    const c = await client(new FakeProc());
    await c.newSession();
    fake.dropAllSockets();
    await until(() => !c.isOpen, 3000, 'socket close');
    expect(fake.active).toBe(true);
    await expect(bidiSessionStatus(fake.url, { webSocket: WS })).resolves.toMatchObject({ ready: false });
    const c2 = await client(new FakeProc());
    await expect(c2.newSession()).rejects.toBeInstanceOf(BidiSessionBusyError);
  });
  it('a second session.new while one is live is refused with the busy error and its message names the recovery', async () => {
    await server();
    const a = await client(new FakeProc());
    await a.newSession();
    const b = await client(new FakeProc());
    const err = await b.newSession().catch((e) => e);
    expect(err).toBeInstanceOf(BidiSessionBusyError);
    expect(err).toBeInstanceOf(BidiCommandError);
    expect(err.code).toBe('session not created');
    expect(err.message).toMatch(/Maximum number of active sessions/);
    expect(err.message).toMatch(/close this Firefox/);
  });
});

describe('BidiClient commands, replies and events', () => {
  it('correlates replies by id even when they arrive out of order', async () => {
    await server();
    fake.on('test.slow', async () => { await new Promise((r) => setTimeout(r, 120)); return { result: { which: 'slow' } }; });
    fake.on('test.fast', () => ({ result: { which: 'fast' } }));
    const c = await client(new FakeProc());
    const order: string[] = [];
    const slow = c.send('test.slow').then((r) => { order.push(r.which); return r; });
    const fast = c.send('test.fast').then((r) => { order.push(r.which); return r; });
    expect(await slow).toEqual({ which: 'slow' });
    expect(await fast).toEqual({ which: 'fast' });
    expect(order).toEqual(['fast', 'slow']);
    const ids = fake.received.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('rejects with the BiDi error code and message on an error reply, and the client stays usable', async () => {
    await server();
    fake.on('test.bad', () => ({ error: { error: 'unknown command', message: 'no such thing' } }));
    const c = await client(new FakeProc());
    const err = await c.send('test.bad').catch((e) => e);
    expect(err).toBeInstanceOf(BidiCommandError);
    expect(err).toMatchObject({ method: 'test.bad', code: 'unknown command' });
    expect(err.message).toContain('no such thing');
    await expect(c.send('session.status')).resolves.toMatchObject({ ready: true });
  });

  it('delivers events to subscribers and stops after unsubscribe', async () => {
    await server();
    const c = await client(new FakeProc());
    const seen: unknown[] = [];
    const off = c.on('log.entryAdded', (p) => seen.push(p));
    fake.event('log.entryAdded', { n: 1 });
    await until(() => seen.length === 1);
    off();
    fake.event('log.entryAdded', { n: 2 });
    await c.send('session.status'); // a round trip: the second event frame arrived before this reply
    expect(seen).toEqual([{ n: 1 }]);
  });

  it('times out a command that is never answered, and a late reply does not break the next command', async () => {
    await server();
    fake.on('test.silent', () => undefined);
    const c = await client(new FakeProc());
    await expect(c.send('test.silent', {}, 80)).rejects.toBeInstanceOf(BidiTimeoutError);
    await expect(c.send('session.status')).resolves.toBeDefined();
  });

  it('rejects an in-flight command with BidiClosedError when the socket drops, and refuses new sends', async () => {
    await server();
    fake.on('test.silent', () => undefined);
    const c = await client(new FakeProc());
    const p = c.send('test.silent', {}, 5000);
    await until(() => fake.count('test.silent') === 1);
    fake.dropAllSockets();
    await expect(p).rejects.toBeInstanceOf(BidiClosedError);
    await expect(c.send('session.status')).rejects.toBeInstanceOf(BidiClosedError);
  });

  it('connect rejects with a clear error when nothing listens', async () => {
    await server();
    const dead = fake.url.replace(String(fake.port), '1');
    await expect(BidiClient.connect(dead, { webSocket: WS, connectTimeoutMs: 2000 })).rejects.toBeInstanceOf(BidiClosedError);
  });

  it('newSession returns and keeps the browser identity from the capabilities', async () => {
    await server();
    const c = await client(new FakeProc());
    const info = await c.newSession();
    expect(info).toMatchObject({ sessionId: 'sess-1', browserName: 'firefox', browserVersion: '162.0', platformName: 'windows' });
    await expect(c.newSession()).rejects.toThrow(/already has a session/);
  });
});

describe('session.end on every exit path (the tested core)', () => {
  it('end() sends session.end, frees the Firefox session, closes the socket, and is idempotent', async () => {
    await server();
    const proc = new FakeProc();
    const c = await client(proc);
    await c.newSession();
    expect(fake.active).toBe(true);
    const [a, b] = await Promise.all([c.end(), c.end()]);
    expect([a, b]).toEqual([true, true]);
    expect(fake.count('session.end')).toBe(1);
    expect(fake.active).toBe(false);
    expect(c.isOpen).toBe(false);
    await expect(bidiSessionStatus(fake.url, { webSocket: WS })).resolves.toMatchObject({ ready: true });
  });

  it('BidiGamePage.close() ends the session so the NEXT client can create one (and a second close is a no-op)', async () => {
    await server();
    const proc = new FakeProc();
    const page = await BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(proc) });
    expect(fake.active).toBe(true);
    await page.close();
    await page.close();
    expect(fake.count('session.end')).toBe(1);
    expect(fake.active).toBe(false);
    const again = await BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(proc) });
    expect(again.browserVersion).toBe('162.0');
    await again.close();
  });

  it('SIGINT sends session.end, then exits 130 when nobody else listens', async () => {
    await server();
    const proc = new FakeProc();
    const c = await client(proc);
    await c.newSession();
    proc.emit('SIGINT');
    await until(() => proc.exits.length === 1, 3000, 'exit after SIGINT');
    expect(fake.count('session.end')).toBe(1);
    expect(fake.active).toBe(false);
    expect(proc.exits).toEqual([130]);
    for (const ev of GUARD_EVENTS) expect(proc.listenerCount(ev)).toBe(0);
  });

  it('SIGTERM sends session.end, then exits 143', async () => {
    await server();
    const proc = new FakeProc();
    const c = await client(proc);
    await c.newSession();
    proc.emit('SIGTERM');
    await until(() => proc.exits.length === 1, 3000, 'exit after SIGTERM');
    expect(fake.count('session.end')).toBe(1);
    expect(fake.active).toBe(false);
    expect(proc.exits).toEqual([143]);
  });

  it('an uncaught exception sends session.end, then exits 1 (an unhandled rejection reaches the same listener)', async () => {
    await server();
    const proc = new FakeProc();
    const c = await client(proc);
    await c.newSession();
    const silence = console.error;
    console.error = () => undefined;
    try {
      proc.emit('uncaughtException', new Error('boom'), 'uncaughtException');
      await until(() => proc.exits.length === 1, 3000, 'exit after uncaught');
    } finally { console.error = silence; }
    expect(fake.count('session.end')).toBe(1);
    expect(fake.active).toBe(false);
    expect(proc.exits).toEqual([1]);
  });

  it('a host process.once cleanup (gfx-ab style) runs to the end: no exit while it is in flight, and the session is ended by the host closing the page', async () => {
    await server();
    const proc = new FakeProc();
    let cleanupDone = false;
    let page!: BidiGamePage;
    proc.once('SIGTERM', () => { // registered BEFORE the session, removes itself as it fires
      void (async () => { await new Promise((r) => setTimeout(r, 150)); await page.close(); cleanupDone = true; })();
    });
    page = await BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(proc) });
    proc.emit('SIGTERM');
    await new Promise((r) => setTimeout(r, 60));
    expect(proc.exits).toEqual([]);          // the guard did not exit under the host's cleanup (Node had already dropped the once listener)
    expect(cleanupDone).toBe(false);
    expect(fake.count('session.end')).toBe(0); // and did not tear the session down under it either
    await until(() => cleanupDone, 3000, 'host cleanup');
    expect(proc.exits).toEqual([]);
    expect(fake.count('session.end')).toBe(1);
    expect(fake.active).toBe(false);
  });

  it('a persistent host SIGTERM listener (perf-steps installStopSignal): the in-flight evaluate is still answered, and session.end waits for the host close()', async () => {
    await server();
    fake.on('script.evaluate', async () => { await new Promise((r) => setTimeout(r, 120)); return { result: { type: 'success', result: { type: 'string', value: '"step finished"' }, realm: 'r' } }; });
    const proc = new FakeProc();
    proc.on('SIGTERM', () => undefined);
    const page = await BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(proc) });
    const inFlight = page.evaluate('window.step()');
    await until(() => fake.count('script.evaluate') === 1);
    proc.emit('SIGTERM');
    expect(await inFlight).toBe('step finished');
    expect(proc.exits).toEqual([]);
    expect(fake.count('session.end')).toBe(0);
    await page.close(); // the host's finally
    expect(fake.count('session.end')).toBe(1);
    expect(fake.active).toBe(false);
  });

  it('a host that handles the signal but never closes: the bounded fallback ends the session', async () => {
    await server();
    const proc = new FakeProc();
    proc.on('SIGINT', () => undefined);
    const c = await client(proc, { hostSignalGraceMs: 120 });
    await c.newSession();
    proc.emit('SIGINT');
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.count('session.end')).toBe(0);
    await until(() => fake.count('session.end') === 1, 3000, 'fallback end');
    expect(proc.exits).toEqual([]);
    expect(fake.active).toBe(false);
  });

  it('the fallback does not fire after a clean close: nothing is logged and no second session.end goes out (N3)', async () => {
    await server();
    const proc = new FakeProc();
    proc.on('SIGINT', () => undefined);
    const logs: string[] = [];
    const c = await client(proc, { hostSignalGraceMs: 80, log: (m: string) => logs.push(m) });
    await c.newSession();
    proc.emit('SIGINT');
    await c.end(); // the host closed in time
    await new Promise((r) => setTimeout(r, 250));
    expect(fake.count('session.end')).toBe(1);
    expect(logs.filter((m) => /was not closed within/.test(m))).toEqual([]); // end() is idempotent, so a stray timer is only visible in its log line
  });

  it('two clients in one process and no host listener: both sessions are ended and the process exits once', async () => {
    await server();
    const proc = new FakeProc();
    const a = await client(proc);
    await a.newSession();
    // Firefox allows one session, so give the second client its own server.
    const first = fake;
    const second = await FakeBidi.start();
    const b = await BidiClient.connect(second.url, { webSocket: WS, proc: asProc(proc) });
    opened.push(b);
    await b.newSession();
    proc.emit('SIGINT');
    await until(() => proc.exits.length >= 1, 3000, 'exit');
    await new Promise((r) => setTimeout(r, 100));
    expect(proc.exits).toEqual([130]);
    expect(first.count('session.end')).toBe(1);
    expect(second.count('session.end')).toBe(1);
    await second.stop();
  });

  it('the process exit event sends session.end best-effort (a tool that calls process.exit without closing)', async () => {
    await server();
    const proc = new FakeProc();
    const c = await client(proc);
    await c.newSession();
    proc.emit('exit', 0);
    await until(() => fake.count('session.end') === 1, 3000, 'session.end after exit');
    expect(fake.active).toBe(false);
    void c;
  });

  it('BidiGamePage.connect ends the session it just created when a later setup step throws', async () => {
    await server();
    fake.on('browsingContext.getTree', () => ({ error: { error: 'unknown error', message: 'tree broke' } }));
    const proc = new FakeProc();
    await expect(BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(proc) })).rejects.toThrow(/tree broke/);
    await until(() => !fake.active, 3000, 'session freed');
    expect(fake.count('session.end')).toBe(1);
    for (const ev of GUARD_EVENTS) expect(proc.listenerCount(ev)).toBe(0);
  });

  it('a refused session.new never sends session.end (the session is not ours) and leaves the other client\'s session alone', async () => {
    await server();
    const a = await client(new FakeProc());
    await a.newSession();
    const proc = new FakeProc();
    await expect(BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(proc) })).rejects.toBeInstanceOf(BidiSessionBusyError);
    expect(fake.count('session.end')).toBe(0);
    expect(fake.active).toBe(true);
    for (const ev of GUARD_EVENTS) expect(proc.listenerCount(ev)).toBe(0);
  });

  it('a signal that lands while session.new is still in flight still ends the session once it exists', async () => {
    await server();
    fake.on('session.new', async () => { await new Promise((r) => setTimeout(r, 100)); fake.active = true; return { result: { sessionId: 'late', capabilities: {} } }; });
    fake.on('session.end', () => { fake.active = false; return { result: {} }; });
    const proc = new FakeProc();
    const c = await client(proc);
    const starting = c.newSession();
    await until(() => fake.count('session.new') === 1);
    proc.emit('SIGTERM');
    await starting;
    await until(() => proc.exits.length === 1, 3000, 'exit');
    expect(fake.count('session.end')).toBe(1);
    expect(fake.active).toBe(false);
  });

  it('a session.new that times out client-side but is created late is ended by end() (F4), and the error says the Firefox may be wedged', async () => {
    await server();
    fake.on('session.new', async () => { await new Promise((r) => setTimeout(r, 150)); fake.active = true; return { result: { sessionId: 'late-1', capabilities: { browserVersion: '162.0' } } }; });
    fake.on('session.end', () => { fake.active = false; return { result: {} }; });
    const c = await client(new FakeProc(), { commandTimeoutMs: 50 });
    const err = await c.newSession().catch((e) => e);
    expect(err).toBeInstanceOf(BidiTimeoutError);
    expect(err.message).toMatch(/may still have created the session/);
    expect(fake.active).toBe(false); // not created yet when we gave up
    await expect(c.end()).resolves.toBe(true);
    expect(fake.count('session.end')).toBe(1);
    expect(fake.active).toBe(false);
  });

  it('a session.new that times out and is never answered: end() gives up after the end timeout, sends no session.end and still closes the socket', async () => {
    await server();
    fake.on('session.new', () => undefined);
    const c = await client(new FakeProc(), { commandTimeoutMs: 40, endTimeoutMs: 100 });
    await expect(c.newSession()).rejects.toBeInstanceOf(BidiTimeoutError);
    await expect(c.end()).resolves.toBe(false);
    expect(fake.count('session.end')).toBe(0);
    expect(c.isOpen).toBe(false);
  });

  it('an error reply with id null (a command the server could not attribute) rejects every pending command at once instead of at its deadline (F8)', async () => {
    await server();
    fake.on('test.a', (_m, sock) => { sock.send(JSON.stringify({ type: 'error', id: null, error: 'invalid argument', message: 'bad frame', stacktrace: '' })); return undefined; });
    fake.on('test.b', () => undefined);
    const c = await client(new FakeProc());
    const b = c.send('test.b', {}, 20_000).catch((e) => e);
    await until(() => fake.count('test.b') === 1);
    const a = await c.send('test.a', {}, 20_000).catch((e) => e);
    expect(a).toBeInstanceOf(BidiCommandError);
    expect(a.code).toBe('invalid argument');
    expect(await b).toBeInstanceOf(BidiCommandError);
    await expect(c.send('session.status')).resolves.toBeDefined(); // the client stays usable
  });

  it('end() still closes the socket and resolves false when session.end is never answered', async () => {
    await server();
    fake.on('session.end', () => undefined);
    const c = await client(new FakeProc(), { endTimeoutMs: 100 });
    await c.newSession();
    await expect(c.end()).resolves.toBe(false);
    expect(c.isOpen).toBe(false);
  });

  it('end() on a client whose socket already dropped does not throw', async () => {
    await server();
    const c = await client(new FakeProc());
    await c.newSession();
    fake.dropAllSockets();
    await until(() => !c.isOpen);
    await expect(c.end()).resolves.toBe(false);
  });

  it('exitGuards:false installs nothing', async () => {
    await server();
    const proc = new FakeProc();
    const c = await client(proc, { exitGuards: false });
    await c.newSession();
    for (const ev of GUARD_EVENTS) expect(proc.listenerCount(ev)).toBe(0);
  });

  it('close removes its guards so a later SIGINT does not touch the finished client', async () => {
    await server();
    const proc = new FakeProc();
    const c = await client(proc);
    await c.newSession();
    for (const ev of GUARD_EVENTS) expect(proc.listenerCount(ev)).toBe(1);
    await c.end();
    for (const ev of GUARD_EVENTS) expect(proc.listenerCount(ev)).toBe(0);
  });
});

/** A fake whose script.evaluate really runs the expression (in a node:vm context), so the wrapper is proven to be valid JS around real tool-shaped expressions. */
function vmEvaluate(sandbox: Record<string, unknown> = {}): Handler {
  return async (m) => {
    try {
      const value = await runInNewContext(m.params.expression, { Promise, setTimeout, JSON, Math, ...sandbox });
      return value === undefined ? { result: { type: 'success', result: { type: 'undefined' }, realm: 'r' } } : { result: { type: 'success', result: { type: 'string', value }, realm: 'r' } };
    } catch (e) {
      return { result: { type: 'exception', realm: 'r', exceptionDetails: { text: `Error: ${(e as Error).message}`, exception: { type: 'error' }, lineNumber: 1, columnNumber: 1 } } };
    }
  };
}

describe('BidiGamePage.evaluate', () => {
  it('sends the wrapped expression with awaitPromise, no ownership, the page context, and parses the string result', async () => {
    await server();
    fake.on('script.evaluate', () => ({ result: { type: 'success', result: { type: 'string', value: '{"a":[1,2],"b":"x"}' }, realm: 'r' } }));
    const page = await BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(new FakeProc()) });
    expect(await page.evaluate('window.thing')).toEqual({ a: [1, 2], b: 'x' });
    const sent = fake.received.find((m) => m.method === 'script.evaluate')!;
    expect(sent.params.expression).toBe('(async () => JSON.stringify(await (window.thing\n)))()');
    expect(sent.params).toMatchObject({ target: { context: 'ctx-1' }, awaitPromise: true, resultOwnership: 'none' });
    await page.close();
  });

  it('round trips real expressions: sync value, promise, nested data, null, undefined, a trailing line comment', async () => {
    await server();
    fake.on('script.evaluate', vmEvaluate());
    const page = await BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(new FakeProc()) });
    expect(await page.evaluate('(() => ({ n: 1.5, s: "x", list: [1, { k: null }] }))()')).toEqual({ n: 1.5, s: 'x', list: [1, { k: null }] });
    expect(await page.evaluate('new Promise((r) => setTimeout(() => r(42), 20))')).toBe(42);
    expect(await page.evaluate('null')).toBeNull();
    expect(await page.evaluate('false')).toBe(false);
    expect(await page.evaluate('(() => {})()')).toBeUndefined();
    expect(await page.evaluate('7 // a trailing comment would eat the closing paren without the newline')).toBe(7);
    await page.close();
  });

  it('strips a trailing semicolon and whitespace before wrapping (Playwright accepts them; LONG_FRAME_OBSERVERS_JS ends with "})();")', async () => {
    await server();
    const window: Record<string, unknown> = {};
    class FakeObserver { constructor(_cb: unknown) {} observe(): void {} }
    fake.on('script.evaluate', vmEvaluate({ window, PerformanceObserver: FakeObserver }));
    const page = await BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(new FakeProc()) });
    expect(await page.evaluate('(() => 5)();')).toBe(5);
    expect(await page.evaluate('(() => 6)() ;  \n\n')).toBe(6);
    expect(await page.evaluate(LONG_FRAME_OBSERVERS_JS)).toBeUndefined();
    expect(window.__loaf).toEqual([]); // the observer IIFE really ran inside the wrapper
    await page.close();
  });

  it('pins the JSON round trip: NaN and Infinity become null, -0 becomes 0, undefined properties vanish', async () => {
    await server();
    fake.on('script.evaluate', vmEvaluate());
    const page = await BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(new FakeProc()) });
    expect(await page.evaluate('NaN')).toBeNull();
    expect(await page.evaluate('({ a: Infinity, b: undefined, c: -0, d: [NaN] })')).toEqual({ a: null, c: 0, d: [null] });
    await page.close();
  });

  it('throws a BidiPageError carrying the page message when the expression throws or the promise rejects', async () => {
    await server();
    fake.on('script.evaluate', vmEvaluate());
    const page = await BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(new FakeProc()) });
    const sync: any = await page.evaluate('(() => { throw new Error("perf-frame-recorder: FramePhaseTimer is disabled"); })()').catch((e) => e);
    expect(sync).toBeInstanceOf(BidiPageError);
    expect(sync.message).toContain('FramePhaseTimer is disabled');
    const rejected: any = await page.evaluate('Promise.reject(new Error("nope"))').catch((e) => e);
    expect(rejected).toBeInstanceOf(BidiPageError);
    expect(rejected.message).toContain('nope');
    expect(rejected.details).toMatchObject({ exception: { type: 'error' } });
    // the session survives a page exception
    expect(await page.evaluate('1 + 1')).toBe(2);
    await page.close();
  });

  it('a malformed exception reply still yields a readable message', async () => {
    await server();
    fake.on('script.evaluate', () => ({ result: { type: 'exception', realm: 'r', exceptionDetails: { exception: { type: 'string', value: 'plain throw' } } } }));
    const page = await BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(new FakeProc()) });
    await expect(page.evaluate('1')).rejects.toThrow(/plain throw/);
    await page.close();
  });
});

describe('BidiGamePage commands', () => {
  async function page(extra: Record<string, unknown> = {}): Promise<BidiGamePage> {
    return BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(new FakeProc()), ...extra });
  }

  it('uses the first existing context, or creates and owns a tab when asked (and closes only what it owns)', async () => {
    await server();
    const reuse = await page();
    expect(reuse.context).toBe('ctx-1');
    await reuse.close();
    expect(fake.count('browsingContext.create')).toBe(0);
    expect(fake.count('browsingContext.close')).toBe(0);
    const own = await page({ newTab: true });
    expect(own.context).toBe('ctx-new');
    await own.close();
    expect(fake.received.find((m) => m.method === 'browsingContext.close')!.params).toEqual({ context: 'ctx-new' });
    expect(fake.methods().lastIndexOf('browsingContext.close')).toBeLessThan(fake.methods().lastIndexOf('session.end'));
  });

  it('close() parks a BORROWED tab on about:blank before ending the session, and a failing navigate still ends it (F7)', async () => {
    await server();
    const p = await page();
    await p.close();
    const nav = fake.received.filter((m) => m.method === 'browsingContext.navigate');
    expect(nav.map((m) => m.params)).toEqual([{ context: 'ctx-1', url: 'about:blank', wait: 'complete' }]);
    expect(fake.methods().indexOf('browsingContext.navigate')).toBeLessThan(fake.methods().indexOf('session.end'));
    fake.on('browsingContext.navigate', () => ({ error: { error: 'unknown error', message: 'navigate broke' } }));
    const q = await page();
    await q.close();
    expect(fake.active).toBe(false);
    // an owned tab is closed, never navigated
    const before = fake.count('browsingContext.navigate');
    const own = await page({ newTab: true });
    await own.close();
    expect(fake.count('browsingContext.navigate')).toBe(before);
  });

  it('a rejected session.subscribe leaves nothing behind: the next onConsole retries it (F8)', async () => {
    await server();
    let first = true;
    fake.on('session.subscribe', () => { if (first) { first = false; return { error: { error: 'unknown error', message: 'nope' } }; } return { result: {} }; });
    const p = await page();
    await expect(p.onConsole(() => undefined)).rejects.toThrow(/nope/);
    const seen: string[] = [];
    await p.onConsole((m) => seen.push(m.text));
    expect(fake.count('session.subscribe')).toBe(2);
    fake.event('log.entryAdded', { type: 'console', method: 'log', level: 'info', text: 'once', timestamp: 1, source: { realm: 'r', context: 'ctx-1' } });
    await until(() => seen.length >= 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual(['once']); // the failed attempt's listener was removed, so no duplicate delivery
    await p.close();
  });

  it('creates a tab when Firefox reports no context', async () => {
    await server();
    fake.on('browsingContext.getTree', () => ({ result: { contexts: [] } }));
    const p = await page();
    expect(p.context).toBe('ctx-new');
    await p.close();
  });

  it('goto navigates with wait:complete by default and maps waitUntil', async () => {
    await server();
    const p = await page();
    await p.goto('http://127.0.0.1:3215/?diag=1');
    await p.goto('http://x/', { waitUntil: 'domcontentloaded' });
    await p.goto('http://y/', { waitUntil: 'commit' });
    const navs = fake.received.filter((m) => m.method === 'browsingContext.navigate').map((m) => m.params);
    expect(navs).toEqual([
      { context: 'ctx-1', url: 'http://127.0.0.1:3215/?diag=1', wait: 'complete' },
      { context: 'ctx-1', url: 'http://x/', wait: 'interactive' },
      { context: 'ctx-1', url: 'http://y/', wait: 'none' },
    ]);
    await p.close();
  });

  it('setViewport and screenshot hit the right commands and decode the PNG', async () => {
    await server();
    fake.on('browsingContext.captureScreenshot', () => ({ result: { data: Buffer.from('PNGBYTES').toString('base64') } }));
    const p = await page();
    await p.setViewport(1568, 775);
    expect(fake.received.find((m) => m.method === 'browsingContext.setViewport')!.params).toEqual({ context: 'ctx-1', viewport: { width: 1568, height: 775 }, devicePixelRatio: 1 });
    expect((await p.screenshot()).toString()).toBe('PNGBYTES');
    await p.close();
  });

  it('setFiles resolves the element to a shared id, then sends input.setFiles with the paths untouched', async () => {
    await server();
    fake.on('script.evaluate', () => ({ result: { type: 'success', result: { type: 'node', sharedId: 'node-7' }, realm: 'r' } }));
    const p = await page();
    const files = ['C:\\Users\\jdoe\\dw-game-files\\client_portal.dat', 'C:\\Users\\jdoe\\dw-game-files\\client_cell_1.dat'];
    await p.setFiles('input[type=file]', files);
    const find = fake.received.find((m) => m.method === 'script.evaluate')!.params;
    expect(find).toMatchObject({ expression: 'document.querySelector("input[type=file]")', resultOwnership: 'root', awaitPromise: false });
    expect(fake.received.find((m) => m.method === 'input.setFiles')!.params).toEqual({ context: 'ctx-1', element: { sharedId: 'node-7' }, files });
    await p.close();
  });

  it('setFiles throws, and sends nothing, when no element matches', async () => {
    await server();
    fake.on('script.evaluate', () => ({ result: { type: 'success', result: { type: 'null' }, realm: 'r' } }));
    const p = await page();
    await expect(p.setFiles('#nope', ['C:\\a'])).rejects.toThrow(/no element matches #nope/);
    expect(fake.count('input.setFiles')).toBe(0);
    await p.close();
  });

  it('onConsole subscribes once, filters to this context, and stops after unsubscribe', async () => {
    await server();
    const p = await page();
    const a: string[] = [];
    const b: string[] = [];
    const offA = await p.onConsole((m) => a.push(`${m.level}:${m.text}`));
    await p.onConsole((m) => b.push(m.text));
    expect(fake.count('session.subscribe')).toBe(1);
    expect(fake.received.find((m) => m.method === 'session.subscribe')!.params).toEqual({ events: ['log.entryAdded'], contexts: ['ctx-1'] });
    const entry = (ctx: string, text: string, level = 'info') => ({ type: 'console', method: 'log', level, text, timestamp: 1, source: { realm: 'r', context: ctx } });
    fake.event('log.entryAdded', entry('ctx-1', 'hello'));
    fake.event('log.entryAdded', entry('other-tab', 'not mine'));
    fake.event('log.entryAdded', { ...entry('ctx-1', 'Uncaught boom', 'error'), type: 'javascript' });
    await until(() => a.length === 2);
    offA();
    fake.event('log.entryAdded', entry('ctx-1', 'after'));
    await until(() => b.length === 3);
    expect(a).toEqual(['info:hello', 'error:Uncaught boom']);
    expect(b).toEqual(['hello', 'Uncaught boom', 'after']);
    await p.close();
  });

  it('waitForFunction polls until truthy and returns the value', async () => {
    await server();
    let n = 0;
    fake.on('script.evaluate', () => ({ result: { type: 'success', result: { type: 'string', value: JSON.stringify(++n >= 3 ? { ready: true } : false) }, realm: 'r' } }));
    const p = await page();
    expect(await p.waitForFunction('window.ready', { pollMs: 5 })).toEqual({ ready: true });
    expect(fake.count('script.evaluate')).toBe(3);
    await p.close();
  });

  it('waitForFunction throws after the timeout and the session is still ended on close', async () => {
    await server();
    fake.on('script.evaluate', () => ({ result: { type: 'success', result: { type: 'string', value: 'false' }, realm: 'r' } }));
    const p = await page();
    await expect(p.waitForFunction('window.never', { pollMs: 5, timeoutMs: 60 })).rejects.toThrow(/still falsy after 60 ms/);
    await p.close();
    expect(fake.active).toBe(false);
  });

  it('waitForTimeout waits at least the delay without touching the wire', async () => {
    await server();
    const p = await page();
    const before = fake.received.length;
    const t0 = Date.now();
    await p.waitForTimeout(40);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(35);
    expect(fake.received.length).toBe(before);
    await p.close();
  });
});

describe('the default WebSocket (Node global)', () => {
  it('connect rejects with a clear error when the runtime has no global WebSocket (Node 20)', async () => {
    await server();
    vi.stubGlobal('WebSocket', undefined);
    try { await expect(BidiClient.connect(fake.url)).rejects.toThrow(/no global WebSocket/); } finally { vi.unstubAllGlobals(); }
  });
  // Runs only where the runtime has the global (the lab's Node 26, Node 22 here); CI's Node 20 skips it and covers the factory path above.
  it.skipIf(typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'undefined')('works against the fake server with the global WebSocket and no factory', async () => {
    await server();
    const proc = new FakeProc();
    const page = await BidiGamePage.connect({ url: fake.url, proc: asProc(proc) });
    expect(page.browserVersion).toBe('162.0');
    await page.close();
    expect(fake.active).toBe(false);
  });
});

describe('PerfPage compatibility', () => {
  it('is assignable to PerfPage (compile-time) and usable through that type', async () => {
    await server();
    fake.on('script.evaluate', () => ({ result: { type: 'success', result: { type: 'string', value: '3' }, realm: 'r' } }));
    const real = await BidiGamePage.connect({ url: fake.url, webSocket: WS, proc: asProc(new FakeProc()) });
    const asPerf: PerfPage = real; // tsc fails here if the shape drifts
    expect(await asPerf.evaluate('1 + 2')).toBe(3);
    await asPerf.waitForTimeout(1);
    await real.close();
  });
});
