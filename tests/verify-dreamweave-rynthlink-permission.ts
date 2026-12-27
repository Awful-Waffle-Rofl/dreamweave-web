/**
 * RynthLink and the browser's permission to reach this PC: what the connector tries, waits for and says in each
 * state. The runtime, session and transport are the real ones; the permission, clock and sockets are stand-ins.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRynthConnector, createRynthSetting, RETRY_MS, RYNTH_LINK_KEY, LOOK_MS } from '../packages/renderer/src/dreamweave/rynthlink/connector.js';
import type { TapSink } from '../packages/renderer/src/dreamweave/rynthlink/contracts.js';
import { RYNTH_COPY } from '../packages/renderer/src/dreamweave/rynthlink/copy.js';
import { createRynthPermission, type RynthPermissionState } from '../packages/renderer/src/dreamweave/rynthlink/permission.js';
import { createRynthRuntime } from '../packages/renderer/src/dreamweave/rynthlink/runtime.js';
import type { LinkTransport } from '../packages/renderer/src/dreamweave/rynthlink/transport.js';
import { openWebSocketTransport, type WebSocketLike } from '../packages/renderer/src/dreamweave/rynthlink/webSocketTransport.js';
import { FakeRynth } from './_harness/fakeRynth.js';
import { charList } from './_harness/rynthWorldRig.js';

const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fakePermission(initial: RynthPermissionState) {
  let state = initial;
  const fns: Array<() => void> = [];
  return {
    get state() { return state; },
    watch: (fn: () => void) => { fns.push(fn); },
    set(next: RynthPermissionState) { state = next; for (const fn of fns) fn(); },
  };
}

function rig(initial: RynthPermissionState, o: { on?: boolean } = {}) {
  let sink: TapSink | null = null;
  const runtime = createRynthRuntime({
    tap: { attach: (s) => { sink = s; }, asRynth: (fn) => ({ value: fn(), sent: [] }) },
    now: () => 0,
    every: () => () => {},
    log: () => {},
  });
  const data = new Map<string, string>(o.on === false ? [] : [[RYNTH_LINK_KEY, '1']]);
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } } as unknown as Storage;
  const pending: Array<{ fn: () => void; ms: number }> = [];
  const attempts: Array<{ host: FakeRynth; signal: AbortSignal; open(): void; fail(): void }> = [];
  const chat: string[] = [];
  const permission = fakePermission(initial);
  let heard: (e: { key: string | null }) => void = () => {};
  const connector = createRynthConnector({
    runtime,
    permission,
    setting: createRynthSetting(storage, { addEventListener: (_type, fn) => { heard = fn; } }),
    openTransport: (signal) => new Promise<LinkTransport>((resolve, reject) => {
      const host = new FakeRynth();
      attempts.push({ host, signal, open: () => resolve(host.transport), fail: () => reject(new Error('refused')) });
    }),
    schedule: (fn, ms) => {
      // The strip icon's look timer is kept apart: these tests are about the retries.
      if (ms === LOOK_MS) return () => {};
      const t = { fn, ms };
      pending.push(t);
      return () => { const i = pending.indexOf(t); if (i >= 0) pending.splice(i, 1); };
    },
    log: () => {},
  });
  connector.bindChat((line) => chat.push(line));
  const last = () => attempts[attempts.length - 1];
  return {
    runtime, permission, connector, attempts, chat, pending, last,
    row: () => connector.status().text,
    select: (account = 'alpha') => sink!.serverMessage(charList(account)),
    enter() { sink!.serverMessage(Uint8Array.of(0x46, 0xf7, 0, 0, 1, 0, 0, 0x50)); connector.chatLogBuilt(); },
    logout: () => sink!.sessionEnded(),
    async open() { last().open(); await flush(); },
    async fail() { last().fail(); await flush(); },
    tick() { connector.setEnabled(false); connector.setEnabled(true); },
    otherTabTicks() { data.set(RYNTH_LINK_KEY, '1'); heard({ key: RYNTH_LINK_KEY }); },
  };
}

/** A navigator.permissions that knows the given names. */
function browser(names: Record<string, string>) {
  const asked: string[] = [];
  const statuses: Record<string, { state: string; onchange: (() => void) | null }> = {};
  for (const [name, state] of Object.entries(names)) statuses[name] = { state, onchange: null };
  return {
    asked,
    statuses,
    query: async ({ name }: { name: string }) => {
      asked.push(name);
      if (!statuses[name]) throw new TypeError('unknown name');
      return statuses[name];
    },
  };
}

describe('the permission', () => {
  it('asks by loopback-network first and follows its changes', async () => {
    const b = browser({ 'loopback-network': 'prompt', 'local-network-access': 'denied' });
    const permission = createRynthPermission(b);
    const seen: string[] = [];
    permission.watch(() => seen.push(permission.state));
    await flush();
    expect(b.asked).toEqual(['loopback-network']);
    b.statuses['loopback-network'].state = 'granted';
    b.statuses['loopback-network'].onchange!();
    expect(seen).toEqual(['prompt', 'granted']);
  });

  it('falls back to local-network-access', async () => {
    const b = browser({ 'local-network-access': 'denied' });
    const permission = createRynthPermission(b);
    await flush();
    expect(b.asked).toEqual(['loopback-network', 'local-network-access']);
    expect(permission.state).toBe('denied');
  });

  it('is unknown, with nothing logged, where no name is known or the query cannot be made', async () => {
    const said = (['log', 'warn', 'error', 'info', 'debug'] as const).map((k) => vi.spyOn(console, k));
    const throwing = { query: () => { throw new Error('no'); } };
    for (const permissions of [browser({}), throwing, {} as never, undefined]) {
      const permission = createRynthPermission(permissions);
      await flush();
      expect(permission.state).toBe('unknown');
    }
    for (const spy of said) expect(spy).not.toHaveBeenCalled();
  });
});

describe('the socket while the browser is asking', () => {
  function socket() {
    const timers: Array<() => void> = [];
    let closed = 0;
    const ws = { binaryType: '', readyState: 0, bufferedAmount: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() { closed++; } } as WebSocketLike;
    return { ws, timers, closed: () => closed, schedule: (fn: () => void) => { timers.push(fn); return () => {}; }, expire() { timers.shift()!(); } };
  }

  it('is not given up at its time limit while held, and is once no longer held', async () => {
    const s = socket();
    let held = true;
    let error = '';
    void openWebSocketTransport({ make: () => s.ws, schedule: s.schedule, holdOpen: () => held }).catch((e: Error) => { error = e.name; });
    s.expire();
    s.expire();
    await flush();
    expect([s.closed(), error]).toEqual([0, '']);
    held = false;
    s.expire();
    await flush();
    expect([s.closed(), error]).toEqual([1, 'timeout']);
  });

  it('reads the page\'s permission by itself, as runtime.ts opens it', async () => {
    vi.resetModules();
    vi.stubGlobal('navigator', { permissions: browser({ 'loopback-network': 'prompt' }) });
    const transport = await import('../packages/renderer/src/dreamweave/rynthlink/webSocketTransport.js');
    const permission = await import('../packages/renderer/src/dreamweave/rynthlink/permission.js');
    permission.pagePermission();
    await flush();
    const s = socket();
    let error = '';
    void transport.openWebSocketTransport({ make: () => s.ws, schedule: s.schedule }).catch((e: Error) => { error = e.name; });
    s.expire();
    await flush();
    expect([s.closed(), error]).toEqual([0, '']);
  });
});

describe('not answered yet (prompt)', () => {
  it('says the browser is waiting while an attempt is open', () => {
    const r = rig('prompt');
    r.select();
    expect(r.row()).toBe(RYNTH_COPY.asking);
  });

  it('a failed attempt is not tried again by itself', async () => {
    const r = rig('prompt');
    r.select();
    await r.fail();
    expect(r.pending).toEqual([]);
    expect(r.attempts.length).toBe(1);
    expect(r.row()).toBe(RYNTH_COPY.noAnswer);
  });

  it.each([
    ['the next character select', (r: ReturnType<typeof rig>) => r.select()],
    ['unticking and ticking the box', (r: ReturnType<typeof rig>) => r.tick()],
    ['the permission being granted', (r: ReturnType<typeof rig>) => r.permission.set('granted')],
  ])('is tried once more on %s, and not by a timer after that', async (_what, act) => {
    const r = rig('prompt');
    r.select();
    await r.fail();
    expect(r.pending).toEqual([]);
    act(r);
    expect(r.attempts.length).toBe(2);
  });

  it('the world entered with the question still open: the attempt stays, and the line says the browser waits', () => {
    const r = rig('prompt');
    r.select();
    r.enter();
    expect(r.last().signal.aborted).toBe(false);
    expect(r.row()).toBe(RYNTH_COPY.asking);
    expect(r.chat).toEqual([RYNTH_COPY.notConnectedWaiting]);
  });

  it('after a closed question the chat line says how to ask again', async () => {
    const r = rig('prompt');
    r.select();
    await r.fail();
    r.enter();
    expect(r.chat).toEqual([RYNTH_COPY.notConnectedNoAnswer]);
  });
});

describe('ticking the box in the world', () => {
  const inWorld = (state: RynthPermissionState) => {
    const r = rig(state, { on: false });
    r.select();
    r.enter();
    r.connector.setEnabled(true);
    return r;
  };

  it('asks at once, sends nothing on the socket, closes it, and links at the next character select', async () => {
    const r = inWorld('prompt');
    expect(r.attempts.length).toBe(1);
    expect(r.row()).toBe(RYNTH_COPY.asking);
    const asked = r.last();
    r.permission.set('granted');
    await r.open();
    expect(asked.host.closed).toBe(true);
    expect(asked.host.received).toEqual([]);
    expect(r.runtime.state).toBe('idle');
    expect(r.row()).toBe(RYNTH_COPY.statusWaiting);
    r.logout();
    r.select();
    await r.open();
    expect(r.last().host.received[0].type).toBe(0x01);
  });

  it('a closed question there is not tried again by itself', async () => {
    const r = inWorld('prompt');
    await r.fail();
    expect(r.pending).toEqual([]);
    expect(r.row()).toBe(RYNTH_COPY.noAnswer);
  });

  it('logging out with the question still open: a fresh attempt links once it is answered', async () => {
    const r = inWorld('prompt');
    r.logout();
    r.select();
    r.permission.set('granted');
    await r.open();
    expect(r.attempts.length).toBe(2);
    expect(r.last().host.received[0].type).toBe(0x01);
  });
});

describe('blocked (denied)', () => {
  it('makes no attempt at all, from a character select or from the box, and says how to allow', () => {
    const r = rig('denied');
    r.select();
    r.tick();
    r.enter();
    r.tick();
    expect(r.attempts).toEqual([]);
    expect(r.pending).toEqual([]);
    expect(r.row()).toBe(RYNTH_COPY.blocked);
    expect(r.chat).toEqual([RYNTH_COPY.notConnectedBlocked]);
  });

  it('connects by itself at character select once allowed', async () => {
    const r = rig('denied');
    r.select();
    expect(r.attempts).toEqual([]);
    r.permission.set('granted');
    expect(r.attempts.length).toBe(1);
    await r.open();
    expect(r.last().host.received[0].type).toBe(0x01);
  });

  it('allowed in the world only waits for the next character select', () => {
    const r = rig('denied');
    r.select();
    r.enter();
    r.permission.set('granted');
    expect(r.attempts).toEqual([]);
    expect(r.row()).toBe(RYNTH_COPY.statusWaiting);
  });

  it('becoming blocked gives up the open attempt and stops the retry', async () => {
    const r = rig('granted');
    r.select();
    await r.fail();
    r.permission.set('denied');
    expect(r.pending).toEqual([]);
    const open = rig('prompt');
    open.select();
    open.permission.set('denied');
    expect(open.last().signal.aborted).toBe(true);
    expect(open.row()).toBe(RYNTH_COPY.blocked);
  });
});

describe('allowed or unknown', () => {
  it('allowed and no answer: not found, tried again, and the lines say Rynth is not running', async () => {
    const r = rig('granted');
    r.select();
    await r.fail();
    expect(r.row()).toBe(RYNTH_COPY.notFoundAllowed);
    expect(r.pending.map((t) => t.ms)).toEqual([RETRY_MS]);
    r.enter();
    expect(r.row()).toBe(RYNTH_COPY.notFoundAllowedWorld);
    expect(r.chat).toEqual([RYNTH_COPY.notConnectedAllowed]);
  });

  it('unknown: tried again as before, with the lines that cover both causes', async () => {
    const r = rig('unknown');
    r.select();
    await r.fail();
    expect(r.row()).toContain('If your browser asks for access, choose Allow.');
    expect(r.pending.map((t) => t.ms)).toEqual([RETRY_MS]);
    r.enter();
    expect(r.chat).toEqual(['Rynth is not connected. Start RynthHost, then log out to character select and back in. If your browser asks for access, choose Allow.']);
  });
});

describe('a retry armed before the permission went back to ask', () => {
  it.each([
    ['a failed attempt', async (r: ReturnType<typeof rig>) => { await r.fail(); }],
    ['a link dropped at character select', async (r: ReturnType<typeof rig>) => { await r.open(); r.last().host.ack(); r.last().host.close(); }],
  ])('by %s dials nothing when its time comes', async (_what, lose) => {
    const r = rig('granted');
    r.select();
    await lose(r);
    expect(r.pending.map((t) => t.ms)).toEqual([RETRY_MS]);
    r.permission.set('prompt');
    r.pending.shift()!.fn();
    expect(r.attempts.length).toBe(1);
  });
});

describe('another tab, and a grant after a failure', () => {
  it('a box ticked in another tab asks nothing here in the world', () => {
    const r = rig('prompt', { on: false });
    r.select();
    r.enter();
    r.otherTabTicks();
    expect(r.connector.enabled).toBe(true);
    expect(r.attempts).toEqual([]);
    expect(r.row()).toBe(RYNTH_COPY.statusWaiting);
  });

  it('granted clears the not found of an earlier attempt', async () => {
    const r = rig('prompt', { on: false });
    r.select();
    r.enter();
    r.connector.setEnabled(true);
    await r.fail();
    expect(r.row()).toBe(RYNTH_COPY.noAnswer);
    r.permission.set('granted');
    expect(r.row()).toBe(RYNTH_COPY.statusWaiting);
  });
});

describe('the lines', () => {
  it('the waiting line says what to do with no question showing; the unknown lines name no browser control', () => {
    expect(RYNTH_COPY.asking).toContain('If no question is showing, click the Rynth icon at the top left.');
    expect(RYNTH_COPY.notFound).toBe('Rynth was not found on this PC. Start RynthHost. If your browser asks for access, choose Allow.');
    expect(RYNTH_COPY.notFoundWorld).toBe('Rynth was not found on this PC. Start RynthHost, then click the Rynth icon at the top left to look again. If your browser asks for access, choose Allow.');
  });
});

describe('what the icon says it is', () => {
  it('covers every character of this browser and says to connect only while Rynth runs', () => {
    expect(RYNTH_COPY.iconAbout).toContain('the characters you play in this browser');
    expect(RYNTH_COPY.iconAbout).toContain('connect only while you run Rynth');
  });
});
