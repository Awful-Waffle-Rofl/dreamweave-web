/**
 * RynthLink's connector: when the page opens a link to the bridge, when it tries again, what it says. The runtime
 * and session are the real ones; the tap, the clock, the setting's storage and the sockets are stand-ins.
 */
import { describe, expect, it } from 'vitest';
import { createRynthConnector, createRynthSetting, RYNTH_LINK_KEY, LOOK_MS } from '../packages/renderer/src/dreamweave/rynthlink/connector.js';
import type { TapSink } from '../packages/renderer/src/dreamweave/rynthlink/contracts.js';
import { RYNTH_COPY } from '../packages/renderer/src/dreamweave/rynthlink/copy.js';
import { createRynthRuntime } from '../packages/renderer/src/dreamweave/rynthlink/runtime.js';
import type { LinkTransport } from '../packages/renderer/src/dreamweave/rynthlink/transport.js';
import { openWebSocketTransport, type WebSocketLike } from '../packages/renderer/src/dreamweave/rynthlink/webSocketTransport.js';
import { FakeRynth } from './_harness/fakeRynth.js';
import { charList } from './_harness/rynthWorldRig.js';

const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

function memory(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
  } as unknown as Storage & { data: Map<string, string> };
}

const playerCreate = (): Uint8Array => Uint8Array.of(0x46, 0xf7, 0, 0, 1, 0, 0, 0x50);

/** Timers fired by hand. */
function timers() {
  const pending: Array<{ fn: () => void; ms: number }> = [];
  /** The strip icon's look timer is kept apart: these tests are about the retries. */
  const looks: Array<{ fn: () => void; ms: number }> = [];
  return {
    pending,
    schedule(fn: () => void, ms: number) {
      const t = { fn, ms };
      const list = ms === LOOK_MS ? looks : pending;
      list.push(t);
      return () => { const i = list.indexOf(t); if (i >= 0) list.splice(i, 1); };
    },
    fire() { for (const t of pending.splice(0)) t.fn(); },
  };
}

function game() {
  let sink: TapSink | null = null;
  let at = 0;
  const runtime = createRynthRuntime({
    tap: { attach: (s) => { sink = s; }, asRynth: (fn) => ({ value: fn(), sent: [] }) },
    now: () => at,
    every: () => () => {},
    log: () => {},
  });
  return {
    runtime,
    advance(ms: number) { at += ms; },
    list: (account = 'alpha') => sink!.serverMessage(charList(account)),
    /** A server message too large for what a handshake may hold. */
    flood() {
      const big = new Uint8Array(5 * 1024 * 1024);
      new DataView(big.buffer).setUint32(0, 0x1234, true);
      sink!.serverMessage(big);
    },
    enter: () => sink!.serverMessage(playerCreate()),
    logout: () => sink!.sessionEnded(),
  };
}

interface Attempt { host: FakeRynth; signal: AbortSignal; open(): void; fail(name?: string): void }

/** The `storage` event of another tab. */
function storageEvents() {
  const listeners: Array<(e: { key: string | null }) => void> = [];
  return {
    addEventListener: (_type: 'storage', fn: (e: { key: string | null }) => void) => { listeners.push(fn); },
    fire: (key: string | null) => { for (const fn of listeners) fn({ key }); },
  };
}

function rig(o: { on?: boolean; storage?: Storage } = {}) {
  const g = game();
  const storage = o.storage ?? memory(o.on === false ? {} : { [RYNTH_LINK_KEY]: '1' });
  const clock = timers();
  const attempts: Attempt[] = [];
  const chat: string[] = [];
  const events = storageEvents();
  const connector = createRynthConnector({
    runtime: g.runtime,
    setting: createRynthSetting(storage, events),
    openTransport: (signal) => new Promise<LinkTransport>((resolve, reject) => {
      const host = new FakeRynth();
      attempts.push({
        host,
        signal,
        open: () => resolve(host.transport),
        fail: (name = 'refused') => { const e = new Error('no'); e.name = name; reject(e); },
      });
    }),
    schedule: clock.schedule,
    log: () => {},
  });
  connector.bindChat((line) => chat.push(line));
  return {
    ...g, storage, clock, attempts, chat, connector, events,
    /** PlayerCreate, then the client builds its chat log. */
    enter() { g.enter(); connector.chatLogBuilt(); },
    last: () => attempts[attempts.length - 1],
    async open() { this.last().open(); await flush(); },
    async fail(name?: string) { this.last().fail(name); await flush(); },
    async link() { this.list(); await this.open(); this.last().host.ack(); },
  };
}

describe('the setting', () => {
  it('is off unless the store holds exactly 1', () => {
    expect(createRynthSetting(memory()).get()).toBe(false);
    expect(createRynthSetting(memory({ [RYNTH_LINK_KEY]: 'true' })).get()).toBe(false);
    expect(createRynthSetting(memory({ [RYNTH_LINK_KEY]: '1' })).get()).toBe(true);
    expect(createRynthSetting(null).get()).toBe(false);
    expect(RYNTH_LINK_KEY).toBe('dw.rynthLink');
  });

  it('reads a store that throws as off, and still holds what is set', () => {
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } } as unknown as Storage;
    const setting = createRynthSetting(broken);
    expect(setting.get()).toBe(false);
    setting.set(true);
    expect(setting.get()).toBe(true);
  });
});

describe('off', () => {
  it('never opens a socket', async () => {
    const r = rig({ on: false });
    r.list();
    r.enter();
    r.logout();
    r.list();
    r.clock.fire();
    await flush();
    expect(r.attempts).toEqual([]);
    expect(r.chat).toEqual([]);
    expect(r.connector.status()).toEqual({ kind: 'off', text: RYNTH_COPY.statusOff });
  });

  it('turning it off closes the link, and the choice is stored', async () => {
    const r = rig();
    await r.link();
    r.connector.setEnabled(false);
    expect(r.last().host.closed).toBe(true);
    expect(r.runtime.state).toBe('idle');
    expect(r.connector.status().kind).toBe('off');
    expect(createRynthSetting(r.storage).get()).toBe(false);
    r.clock.fire();
    expect(r.attempts.length).toBe(1);
  });
});

describe('connecting at character select', () => {
  it('opens nothing before the list, then says HELLO with an empty token', async () => {
    const r = rig();
    expect(r.attempts.length).toBe(0);
    expect(r.connector.status()).toEqual({ kind: 'waiting', text: RYNTH_COPY.statusWaiting });
    r.list();
    expect(r.attempts.length).toBe(1);
    expect(r.connector.status()).toEqual({ kind: 'connecting', text: RYNTH_COPY.statusConnecting });
    await r.open();
    const hello = r.last().host.received[0];
    expect(hello.type).toBe(0x01);
    expect(hello.json).toMatchObject({ token: '', account: 'alpha' });
    r.last().host.ack();
    expect(r.connector.status()).toEqual({ kind: 'connected', text: RYNTH_COPY.statusConnected });
  });

  it('opens nothing for a list whose account cannot be read', () => {
    const r = rig();
    r.list('');
    expect(r.attempts.length).toBe(0);
  });

  it('never has two attempts at once', async () => {
    const r = rig();
    r.list();
    r.list();
    r.connector.setEnabled(true);
    expect(r.attempts.length).toBe(1);
  });

  it.each([
    ['the setting goes off', (r: ReturnType<typeof rig>) => r.connector.setEnabled(false)],
    ['the world is entered', (r: ReturnType<typeof rig>) => r.enter()],
    ['the game connection ends', (r: ReturnType<typeof rig>) => r.logout()],
  ])('gives up the attempt in flight at once when %s, with no retry', async (_what, act) => {
    const r = rig();
    r.list();
    const first = r.last(); // entering the world starts a look after it
    act(r);
    expect(first.signal.aborted).toBe(true);
    first.fail();
    await flush();
    expect(r.clock.pending).toEqual([]);
    expect(r.connector.status().kind).not.toBe('problem');
  });

  it('off then on starts a fresh attempt straight away, and the old result counts for nothing', async () => {
    const r = rig();
    r.list();
    r.connector.setEnabled(false);
    r.connector.setEnabled(true);
    expect(r.attempts.length).toBe(2);
    r.attempts[0].fail();
    await flush();
    expect(r.clock.pending).toEqual([]);
    expect(r.connector.status().kind).toBe('connecting');
    await r.open();
    r.last().host.ack();
    expect(r.connector.status().kind).toBe('connected');
  });

  it('closes a socket that opens after its attempt was given up, and keeps the fresh one', async () => {
    const r = rig();
    r.list();
    r.connector.setEnabled(false);
    r.connector.setEnabled(true);
    r.attempts[0].open();
    await flush();
    expect(r.attempts[0].host.closed).toBe(true);
    expect(r.attempts[0].host.received).toEqual([]);
    await r.open();
    r.last().host.ack();
    expect(r.connector.status().kind).toBe('connected');
  });

  it.each([
    ['the game connection ends', (r: ReturnType<typeof rig>) => r.logout()],
    ['the setting goes off', (r: ReturnType<typeof rig>) => r.connector.setEnabled(false)],
  ])('drops a waiting retry when %s', async (_what, act) => {
    const r = rig();
    r.list();
    await r.fail();
    expect(r.clock.pending.length).toBe(1);
    act(r);
    expect(r.clock.pending).toEqual([]);
  });

  it('does not try again after an overflow', async () => {
    const r = rig();
    r.list();
    await r.open();
    r.flood();
    expect(r.runtime.state).toBe('idle');
    expect(r.clock.pending).toEqual([]);
    expect(r.connector.status().kind).toBe('waiting');
  });

  it('a link that fails after a disconnect arms nothing and delays nothing', async () => {
    const r = rig();
    r.list();
    await r.open();
    r.logout();
    r.last().host.close();
    expect(r.clock.pending).toEqual([]);
    expect(r.connector.status().kind).toBe('waiting');
    r.list();
    expect(r.attempts.length).toBe(2);
  });

  it('follows the setting as another tab changes it', async () => {
    const r = rig();
    await r.link();
    let told = 0;
    r.connector.onChange(() => { told++; });
    r.storage.setItem(RYNTH_LINK_KEY, '0');
    r.events.fire('something.else');
    expect(r.connector.enabled).toBe(true);
    r.events.fire(RYNTH_LINK_KEY);
    expect(r.connector.enabled).toBe(false);
    expect(r.last().host.closed).toBe(true);
    expect(told).toBe(1);
    r.storage.setItem(RYNTH_LINK_KEY, '1');
    r.events.fire(RYNTH_LINK_KEY);
    expect(r.attempts.length).toBe(2);
  });

  it('tries again 5 s after a failed attempt ended, and not before', async () => {
    const r = rig();
    r.list();
    expect(r.clock.pending).toEqual([]);
    await r.fail('timeout');
    expect(r.clock.pending.map((t) => t.ms)).toEqual([5000]);
    r.list();
    expect(r.attempts.length).toBe(1);
    expect(r.connector.status()).toEqual({ kind: 'problem', text: RYNTH_COPY.notFound });
    r.clock.fire();
    expect(r.attempts.length).toBe(2);
    expect(r.connector.status().kind).toBe('problem'); // no flicker while it goes on trying
    await r.open();
    r.last().host.ack();
    expect(r.connector.status().kind).toBe('connected');
  });

  it.each([
    ['closed by the bridge before Rynth answered', (h: FakeRynth) => h.close(), RYNTH_COPY.notFound],
    ['a bad HELLO_ACK', (h: FakeRynth) => h.ack('nonsense'), RYNTH_COPY.unexpected],
    ['another protocol', (h: FakeRynth) => h.ack({ protocol: 2 }), RYNTH_COPY.unexpected],
  ])('%s: a problem line and another try', async (_what, act, text) => {
    const r = rig();
    r.list();
    await r.open();
    act(r.last().host);
    expect(r.connector.status()).toEqual({ kind: 'problem', text });
    r.clock.fire();
    expect(r.attempts.length).toBe(2);
  });

  it('a session time limit is the unexpected line', async () => {
    const r = rig();
    r.list();
    await r.open();
    r.advance(20_000);
    r.last().host.frame(0x81, new TextEncoder().encode('{"protocol":1,"commandPrefixes":[]}'));
    expect(r.connector.status()).toEqual({ kind: 'problem', text: RYNTH_COPY.unexpected });
  });

  it('a link lost at character select is tried again', async () => {
    const r = rig();
    await r.link();
    r.last().host.close();
    expect(r.connector.status().kind).toBe('connecting');
    r.clock.fire();
    expect(r.attempts.length).toBe(2);
  });

  it('closes the old link on an account change, then opens one for the new account', async () => {
    const r = rig();
    await r.link();
    r.logout();
    r.list('beta');
    expect(r.attempts[0].host.closed).toBe(true);
    expect(r.attempts.length).toBe(2);
    await r.open();
    expect(r.last().host.received[0].json).toMatchObject({ account: 'beta' });
  });

  it.each([
    ['the setting was turned off', (r: ReturnType<typeof rig>) => r.connector.setEnabled(false)],
    ['the world was entered', (r: ReturnType<typeof rig>) => r.enter()],
    ['the game connection ended', (r: ReturnType<typeof rig>) => r.logout()],
  ])('closes the socket of an attempt that finishes after %s', async (_what, act) => {
    const r = rig();
    r.list();
    act(r);
    await r.open();
    expect(r.last().host.closed).toBe(true);
    expect(r.last().host.received).toEqual([]);
  });

  it('leaves a link someone else opened alone', async () => {
    const r = rig();
    r.list();
    const script = new FakeRynth();
    r.runtime.open(script.transport, 'REDACTED');
    await r.open();
    expect(r.last().host.closed).toBe(true);
    expect(script.closed).toBe(false);
  });
});

describe('in the world', () => {
  it('never retries there: one look, and no retry timer', async () => {
    const r = rig();
    r.list();
    await r.fail();
    r.enter();
    expect(r.clock.pending).toEqual([]);
    r.clock.fire();
    await flush();
    expect(r.attempts.length).toBe(2);
  });

  it.each([
    ['not found', async (r: ReturnType<typeof rig>) => { await r.fail(); }, RYNTH_COPY.notFoundWorld, RYNTH_COPY.notConnected],
    ['unexpected', async (r: ReturnType<typeof rig>) => { await r.open(); r.last().host.ack({ protocol: 2 }); }, RYNTH_COPY.unexpectedWorld, RYNTH_COPY.notConnectedUnexpected],
  ])('keeps the reason (%s) through world entry, for the row and the chat line', async (_what, act, status, line) => {
    const r = rig();
    r.list();
    await act(r);
    r.enter();
    expect(r.connector.status()).toEqual({ kind: 'problem', text: status });
    expect(r.chat).toEqual([line]);
    r.connector.setEnabled(false);
    r.connector.setEnabled(true);
    expect(r.connector.status().kind).toBe('waiting');
  });

  it('does not try after an attempt fails there', async () => {
    const r = rig();
    r.list();
    r.enter();
    await r.fail();
    expect(r.clock.pending).toEqual([]);
  });

  it('says once per login that Rynth is not connected', async () => {
    const r = rig();
    r.list();
    r.enter();
    r.enter();
    expect(r.chat).toEqual([RYNTH_COPY.notConnected]);
    r.logout();
    r.list();
    r.enter();
    expect(r.chat.length).toBe(2);
  });

  it('keeps the line until there is a chat to say it in', () => {
    const g = game();
    const connector = createRynthConnector({
      runtime: g.runtime, setting: createRynthSetting(memory({ [RYNTH_LINK_KEY]: '1' })),
      openTransport: () => new Promise(() => {}), schedule: timers().schedule, log: () => {},
    });
    g.list();
    g.enter();
    const chat: string[] = [];
    connector.bindChat((l) => chat.push(l));
    expect(chat).toEqual([]); // the log there now is the one about to be thrown away
    connector.chatLogBuilt();
    connector.chatLogBuilt();
    expect(chat).toEqual([RYNTH_COPY.notConnected]);
  });

  it('says nothing about a link that was made', async () => {
    const r = rig();
    await r.link();
    r.enter();
    expect(r.chat).toEqual([]);
  });

  it('waits for a handshake still going before saying it', async () => {
    const r = rig();
    r.list();
    await r.open();
    r.enter();
    expect(r.chat).toEqual([]);
    r.last().host.ack();
    expect(r.chat).toEqual([]);

    const s = rig();
    s.list();
    await s.open();
    s.enter();
    s.last().host.close();
    expect(s.chat).toEqual([RYNTH_COPY.notConnected]);
    expect(s.clock.pending).toEqual([]);
  });

  it('an overflow there is the too-late line, for the row and the chat', async () => {
    const r = rig();
    r.list();
    await r.open();
    r.enter();
    r.flood();
    expect(r.connector.status()).toEqual({ kind: 'problem', text: RYNTH_COPY.late });
    expect(r.chat).toEqual([RYNTH_COPY.late]);
  });

  it('a log out on the same connection tries again, and retries a failure', async () => {
    const r = rig();
    await r.link();
    r.enter();
    r.last().host.close();
    const look = r.last(); // a lost link in the world is looked for at once
    r.list(); // no disconnect: the same game connection
    expect(look.signal.aborted).toBe(true);
    expect(r.attempts.length).toBe(3);
    expect(r.connector.status()).toEqual({ kind: 'connecting', text: RYNTH_COPY.statusConnecting });
    await r.fail();
    expect(r.connector.status()).toEqual({ kind: 'problem', text: RYNTH_COPY.notFound });
    expect(r.clock.pending.map((t) => t.ms)).toEqual([5000]);
  });

  it('a link lost once does not excuse the next one that is never made', async () => {
    const r = rig();
    await r.link();
    r.last().host.close();
    r.clock.fire();
    await r.open();
    r.last().host.close();
    expect(r.connector.status()).toEqual({ kind: 'problem', text: RYNTH_COPY.notFound });
  });

  it('a link that succeeds clears the problem before it', async () => {
    const r = rig();
    r.list();
    await r.fail();
    r.clock.fire();
    await r.open();
    r.last().host.ack();
    r.last().host.close();
    expect(r.connector.status().kind).toBe('connecting');
  });

  it('the end of the game connection clears the problem', async () => {
    const r = rig();
    r.list();
    await r.fail();
    r.logout();
    expect(r.connector.status()).toEqual({ kind: 'waiting', text: RYNTH_COPY.statusWaiting });
  });

  it('follows a whole storage cleared in another tab', () => {
    const r = rig();
    r.storage.setItem(RYNTH_LINK_KEY, '0');
    r.events.fire(null);
    expect(r.connector.enabled).toBe(false);
  });

  it('does nothing for a storage event that leaves the value as it was', async () => {
    const r = rig();
    r.list();
    await r.fail();
    r.events.fire(RYNTH_LINK_KEY);
    expect(r.clock.pending.length).toBe(1);
    expect(r.connector.status().kind).toBe('problem');
  });

  it('a lost link is a problem until the next character select', async () => {
    const r = rig();
    await r.link();
    r.enter();
    r.last().host.close();
    expect(r.connector.status()).toEqual({ kind: 'problem', text: RYNTH_COPY.lost });
    expect(r.clock.pending).toEqual([]);
    r.logout();
    r.list();
    expect(r.attempts.length).toBe(3); // the lost link's look, then the next character select's attempt
    expect(r.connector.status().kind).toBe('connecting');
  });

  it('turned on there, with the login no longer held, only looks and waits', async () => {
    const r = rig({ on: false });
    r.list();
    r.enter();
    r.connector.setEnabled(true);
    expect(r.attempts.length).toBe(1);
    await r.open();
    expect(r.last().host.closed).toBe(true);
    expect(r.last().host.received).toEqual([]);
    expect(r.connector.status()).toEqual({ kind: 'waiting', text: RYNTH_COPY.statusWaiting });
  });

  it('turned on at character select, tries at once', () => {
    const r = rig({ on: false });
    r.list();
    r.connector.setEnabled(true);
    expect(r.attempts.length).toBe(1);
  });
});

describe('listeners', () => {
  it('are told of each change once, until they leave', async () => {
    const r = rig();
    const seen: string[] = [];
    const leave = r.connector.onChange(() => seen.push(r.connector.status().kind));
    await r.link();
    expect(seen).toEqual(['connecting', 'connected']);
    leave();
    r.connector.setEnabled(false);
    expect(seen.length).toBe(2);
  });

  it('a throwing runtime observer does not disturb the session', () => {
    const g = game();
    const boom = (): void => { throw new Error('observer'); };
    g.runtime.observe({ linkState: boom, characterList: boom, worldEntered: boom, sessionEnded: boom });
    const host = new FakeRynth();
    g.list();
    g.runtime.open(host.transport, '');
    host.ack();
    expect(g.runtime.state).toBe('linked');
    g.enter();
    expect(g.runtime.late).toBe(true);
    g.logout();
    g.list();
    expect(g.runtime.late).toBe(false);
  });
});

describe('end to end over the WebSocket transport', () => {
  class Socket implements WebSocketLike {
    binaryType = 'blob';
    readyState = 0;
    bufferedAmount = 0;
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    /** The frames sent, as [type, body]. */
    readonly frames: Array<[number, Uint8Array]> = [];
    send(data: Uint8Array): void { this.frames.push([data[4], data.slice(5)]); }
    close(): void { this.readyState = 3; }
    open(): void { this.readyState = 1; this.onopen?.(); }
    drop(): void { this.readyState = 3; this.onclose?.(); }
    /** HELLO_ACK, in two chunks. */
    ack(): void {
      const body = new TextEncoder().encode(JSON.stringify({ protocol: 1, commandPrefixes: ['/ra'], features: [] }));
      const frame = new Uint8Array(5 + body.length);
      new DataView(frame.buffer).setUint32(0, body.length + 1, true);
      frame[4] = 0x81;
      frame.set(body, 5);
      for (const part of [frame.slice(0, 3), frame.slice(3)]) this.onmessage?.({ data: part.buffer });
    }
  }

  it('list, HELLO, linked, world, remote close, and the next list links again', async () => {
    const g = game();
    const sockets: Socket[] = [];
    const urls: string[] = [];
    const connector = createRynthConnector({
      runtime: g.runtime,
      setting: createRynthSetting(memory({ [RYNTH_LINK_KEY]: '1' })),
      openTransport: () => openWebSocketTransport({
        make: (u) => { urls.push(u); const s = new Socket(); sockets.push(s); return s; },
        schedule: () => () => {},
      }),
      schedule: timers().schedule,
      log: () => {},
    });
    g.list();
    sockets[0].open();
    await flush();
    expect(urls).toEqual(['ws://127.0.0.1:9191']);
    expect(sockets[0].frames[0][0]).toBe(0x01);
    expect(JSON.parse(new TextDecoder().decode(sockets[0].frames[0][1]))).toMatchObject({ token: '', account: 'alpha' });
    sockets[0].ack();
    expect(connector.status().kind).toBe('connected');
    g.enter();
    sockets[0].drop();
    expect(connector.status()).toEqual({ kind: 'problem', text: RYNTH_COPY.lost });
    // The lost link is looked for at once: a socket that says nothing and is closed.
    sockets[1].open();
    await flush();
    expect([sockets[1].frames, sockets[1].readyState]).toEqual([[], 3]);
    g.logout();
    g.list();
    sockets[2].open();
    await flush();
    sockets[2].ack();
    expect(connector.status().kind).toBe('connected');
    expect(sockets.length).toBe(3);
  });
});
